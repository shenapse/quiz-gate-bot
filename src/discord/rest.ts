import {
  MessageFlags,
  type APIGuildMember,
  type APIInteractionResponseCallbackData,
  type APIRole,
  type APIUser,
  type RESTPatchAPIInteractionOriginalResponseJSONBody,
} from "discord-api-types/v10";
import { UserFacingError } from "../errors";
import type { HandlerContext } from "../handlers/context";
import { isDangerousRole } from "./role-permissions";

const API = "https://discord.com/api/v10";

// 応答後に処理を続けられるのは30秒までのため、ロールの付与とパネルの投稿は、
// 結果の表示まで含めた制限時間の合計がこれに収まるようにする
const MAX_ATTEMPTS = 3;
const ATTEMPT_TIMEOUT_MS = 4000;
const READ_BUDGET_MS = 4000;
const WRITE_BUDGET_MS = 8000;
const FIRST_RETRY_MS = 300;

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

type HttpContext = Pick<HandlerContext, "env" | "fetch" | "now" | "sleep">;
type RestContext = HttpContext & Pick<HandlerContext, "report">;

const authorization = (ctx: Pick<HttpContext, "env">) => ({ Authorization: `Bot ${ctx.env.DISCORD_BOT_TOKEN}` });

const UNKNOWN_MEMBER = 10007;

const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MESSAGE = 10008;

const hasCode = (description: string, ...codes: number[]) => new RegExp(`"code":\\s*(${codes.join("|")})\\b`).test(description);

export const describeResponse = async (response: Response) => `HTTP ${response.status}: ${await response.text().catch(() => "")}`;

interface RequestOptions {
  /** 再試行と待機を含めた制限時間 */
  budgetMs: number;
  /** 届いたか分からないときも再送してよいか。false なら、処理されていないことが確実なときだけ再送する */
  idempotent?: boolean;
  /** インタラクションへの最初の応答が Discord に届く前の 404 を再試行する */
  retryNotFound?: boolean;
  /** 届いたか分からない失敗（通信の失敗や 5xx）が起きたとき、再試行の成否にかかわらず呼ばれる */
  onUncertain?: () => void;
}

/** Discord が指定した待ち時間。指定がなければ、回数に応じて延ばす。 */
function retryDelay(response: Response | undefined, attempt: number): number {
  const seconds = Number(response?.headers.get("Retry-After") || NaN);
  return seconds >= 0 ? seconds * 1000 : FIRST_RETRY_MS * 2 ** (attempt - 1);
}

/** 429 と一時的な障害を、回数と制限時間の範囲で再試行する。使い切ったら最後の応答を返すか、例外を投げる。 */
async function request(
  ctx: HttpContext,
  url: string,
  init: RequestInit,
  { budgetMs, idempotent = true, retryNotFound = false, onUncertain }: RequestOptions,
): Promise<Response> {
  const deadline = ctx.now().getTime() + budgetMs;
  const remaining = () => deadline - ctx.now().getTime();
  for (let attempt = 1; ; attempt++) {
    let response: Response | undefined;
    let failure: unknown;
    try {
      const signal = AbortSignal.timeout(Math.max(1, Math.min(ATTEMPT_TIMEOUT_MS, remaining())));
      response = await ctx.fetch(url, { ...init, signal });
    } catch (error) {
      failure = error;
    }
    const uncertain = !response || response.status >= 500;
    if (uncertain) onUncertain?.();
    const retryable = uncertain ? idempotent : response!.status === 429 || (retryNotFound && response!.status === 404);
    const delay = retryDelay(response, attempt);
    if (!retryable || attempt >= MAX_ATTEMPTS || delay >= remaining()) {
      if (response) return response;
      throw failure;
    }
    void response?.body?.cancel().catch(() => {});
    await ctx.sleep(delay);
  }
}

const get = (ctx: HttpContext, path: string): Promise<Response> =>
  request(ctx, `${API}${path}`, { headers: authorization(ctx) }, { budgetMs: READ_BUDGET_MS });

const requestRole = (ctx: HttpContext, guildId: string, roleId: string) => get(ctx, `/guilds/${guildId}/roles/${roleId}`);

/** 結果が分からなかった付与が、実際には成功していたかを確認する。確認できなければ false。 */
async function hasRole(ctx: HttpContext, target: { guildId: string; userId: string; roleId: string }): Promise<boolean> {
  try {
    const response = await get(ctx, `/guilds/${target.guildId}/members/${target.userId}`);
    return response.ok && ((await response.json()) as APIGuildMember).roles.includes(target.roleId);
  } catch {
    return false;
  }
}

/**
 * ロールを付与する。成功なら null、失敗なら利用者向けの説明を返す。
 * ロールの権限はゲートの作成後にも変わるため、付与の直前に確認し、確認できなければ付与しない。
 */
export async function grantRole(
  ctx: RestContext,
  target: { guildId: string; userId: string; roleId: string },
): Promise<string | null> {
  let response: Response;
  let uncertain = false;
  try {
    response = await requestRole(ctx, target.guildId, target.roleId);
    if (response.ok) {
      if (isDangerousRole((await response.json()) as APIRole)) {
        ctx.report({
          title: "Role grant blocked",
          cause: "The role has admin or moderation permissions.",
          critical: {
            key: `grant:${target.roleId}`,
            action: `Members who pass cannot receive <@&${target.roleId}>, because the bot never gives out roles with admin or moderation permissions. Remove those permissions from the role, or choose another role under **Title & role** of the gate.`,
          },
        });
        return "This role has admin or moderation permissions, so the bot can't give it out. Please let a server admin know.";
      }
      response = await request(
        ctx,
        `${API}/guilds/${target.guildId}/members/${target.userId}/roles/${target.roleId}`,
        { method: "PUT", headers: { ...authorization(ctx), "X-Audit-Log-Reason": "Quiz Gate passed" } },
        { budgetMs: WRITE_BUDGET_MS, onUncertain: () => (uncertain = true) },
      );
    }
  } catch (error) {
    if (uncertain && (await hasRole(ctx, target))) return null;
    ctx.report({ title: "Role grant request failed", cause: error });
    return "Discord could not be reached. Please wait a moment, then try again.";
  }
  if (response.ok || (uncertain && (await hasRole(ctx, target)))) return null;

  const cause = await describeResponse(response);
  // 受験者が退出しただけの 404 は、スタッフが対応することがない
  const memberLeft = response.status === 404 && hasCode(cause, UNKNOWN_MEMBER);
  const needsStaff = response.status === 403 || (response.status === 404 && !memberLeft);
  ctx.report({
    title: "Role grant rejected",
    cause,
    ...(needsStaff && {
      critical: {
        key: `grant:${target.roleId}`,
        action:
          response.status === 403
            ? `Members who pass cannot receive <@&${target.roleId}>. Give the bot Manage Roles and move its role above that role.`
            : `The role to grant (\`${target.roleId}\`) no longer exists. Choose another role under **Title & role** of the gate.`,
      },
    }),
  });
  if (memberLeft) return "The member is no longer in this server.";
  switch (response.status) {
    case 401:
      return "There is a problem with the bot's setup. Please let a server admin know.";
    case 403:
      return "The bot isn't allowed to give out this role. Please let a server admin know.\n-# Admins: check that the bot has Manage Roles and that its role is above this one.";
    case 404:
      return "This role no longer exists. Please let a server admin know.";
    case 429:
      return "Discord is busy. Please wait a moment, then try again.";
    default:
      return `Discord returned an error (${response.status}). Please wait a moment, then try again.`;
  }
}

/** 権限を確認できないまま操作を続けないよう、読み取れなければ例外を投げる。404 なら null。 */
async function readRoles<T>(ctx: RestContext, load: () => Promise<Response>): Promise<T | null> {
  try {
    const response = await load();
    if (response.status === 404) return null;
    if (response.ok) return (await response.json()) as T;
    ctx.report({ title: "Role fetch rejected", cause: await describeResponse(response) });
  } catch (error) {
    ctx.report({ title: "Role fetch failed", cause: error });
  }
  throw new UserFacingError("The role's permissions could not be checked, so nothing was done. Please wait a moment and try again.");
}

/** ロールの現在の情報を取得する。削除済みなら null。 */
export const fetchRole = (ctx: RestContext, guildId: string, roleId: string): Promise<APIRole | null> =>
  readRoles<APIRole>(ctx, () => requestRole(ctx, guildId, roleId));

/** サーバーのすべてのロールの現在の情報を取得する。 */
export const fetchRoles = async (ctx: RestContext, guildId: string): Promise<APIRole[]> =>
  (await readRoles<APIRole[]>(ctx, () => get(ctx, `/guilds/${guildId}/roles`))) ?? [];

export interface RoleSetup {
  guildId: string;
  /** サーバーのすべてのロール */
  roles: APIRole[];
  /** Bot に付いているロール（@everyone は含まない） */
  botRoleIds: string[];
}

function readRoleSetup(ctx: HttpContext, guildId: string): [roles: Promise<APIRole[]>, botRoleIds: Promise<string[]>] {
  const read = async <T>(path: string): Promise<T> => {
    const response = await get(ctx, path);
    if (!response.ok) throw new Error(`${path}: ${await describeResponse(response)}`);
    return (await response.json()) as T;
  };
  return [
    read<APIRole[]>(`/guilds/${guildId}/roles`),
    // 古いアプリでは Bot のユーザー ID が Application ID と異なるため、問い合わせる
    read<APIUser>("/users/@me").then((bot) => read<APIGuildMember>(`/guilds/${guildId}/members/${bot.id}`)).then((member) => member.roles),
  ];
}

/** Bot がロールを付与できるかの判断に必要な、サーバーの現在の状態を取得する。取得できなければ例外を投げる。 */
export async function fetchRoleSetup(ctx: HttpContext, guildId: string): Promise<RoleSetup> {
  const [roles, botRoleIds] = await Promise.all(readRoleSetup(ctx, guildId));
  return { guildId, roles, botRoleIds };
}

/** fetchRoleSetup と同じ状態を、取得できた範囲で返す。取得できなかったものは null にし、原因を `errors` に入れる。 */
export async function probeRoleSetup(
  ctx: HttpContext,
  guildId: string,
): Promise<{ guildId: string; roles: APIRole[] | null; botRoleIds: string[] | null; errors: unknown[] }> {
  const [roles, botRoleIds] = await Promise.allSettled(readRoleSetup(ctx, guildId));
  return {
    guildId,
    roles: roles.status === "fulfilled" ? roles.value : null,
    botRoleIds: botRoleIds.status === "fulfilled" ? botRoleIds.value : null,
    errors: [roles, botRoleIds].flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
  };
}

/** チャンネルへの投稿だけを行う。`allowed_mentions` を指定しない限り誰にもメンションしない。 */
export const sendMessage = (
  ctx: HttpContext,
  channelId: string,
  message: APIInteractionResponseCallbackData,
  onUncertain?: () => void,
): Promise<Response> =>
  request(
    ctx,
    `${API}/channels/${channelId}/messages`,
    {
      method: "POST",
      headers: { ...authorization(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        allowed_mentions: { parse: [] },
        ...message,
        // 届いていた投稿を再送しても、Discord が同じ nonce の投稿を二重に作らない（nonce は25文字まで）
        nonce: crypto.randomUUID().replaceAll("-", "").slice(0, 25),
        enforce_nonce: true,
      }),
    },
    { budgetMs: WRITE_BUDGET_MS, onUncertain },
  );

/** 投稿されたかどうかを確認できなかったエラー */
export class PostUnconfirmedError extends UserFacingError {
  override name = "PostUnconfirmedError";
}

/** 操作者の指示でチャンネルにメッセージを投稿し、その ID を返す（読み取れなければ null）。失敗は操作者に伝える。 */
export async function postMessage(
  ctx: RestContext,
  channelId: string,
  message: APIInteractionResponseCallbackData,
): Promise<string | null> {
  const unconfirmed = () =>
    new PostUnconfirmedError(
      `Could not confirm whether the message was posted. Check <#${channelId}>, and try again in a minute if it is not there.`,
    );
  let response: Response;
  let uncertain = false;
  try {
    response = await sendMessage(ctx, channelId, message, () => (uncertain = true));
  } catch (error) {
    ctx.report({ title: "Message post failed", cause: error });
    throw unconfirmed();
  }
  if (response.ok) {
    const posted = (await response.json().catch(() => null)) as { id?: string } | null;
    return posted?.id ?? null;
  }

  ctx.report({ title: "Message post rejected", cause: `Channel ${channelId}\n${await describeResponse(response)}` });
  if (uncertain) throw unconfirmed();
  if (response.status === 403) {
    throw new UserFacingError(
      `The bot cannot post in <#${channelId}>. Give it the View Channel, Send Messages and Embed Links permissions.`,
    );
  }
  throw new UserFacingError(`Could not post the message (HTTP ${response.status}). Please wait a moment and try again.`);
}

/** `gone` は、メッセージかチャンネルが削除されていて更新する必要がないこと */
export type EditResult = { status: "updated" | "gone" } | { status: "failed"; cause: string };

/** Bot が投稿したメッセージを書き換える。指定しなかった部分は変わらない。 */
export async function editMessage(
  ctx: HttpContext,
  target: { channelId: string; messageId: string },
  message: APIInteractionResponseCallbackData,
  budgetMs: number,
): Promise<EditResult> {
  try {
    const response = await request(
      ctx,
      `${API}/channels/${target.channelId}/messages/${target.messageId}`,
      {
        method: "PATCH",
        headers: { ...authorization(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ allowed_mentions: { parse: [] }, ...message }),
      },
      { budgetMs: Math.min(budgetMs, WRITE_BUDGET_MS) },
    );
    if (response.ok) return { status: "updated" };
    const cause = await describeResponse(response);
    const gone = response.status === 404 && hasCode(cause, UNKNOWN_CHANNEL, UNKNOWN_MESSAGE);
    return gone ? { status: "gone" } : { status: "failed", cause };
  } catch (error) {
    return { status: "failed", cause: String(error) };
  }
}

export interface InteractionTarget {
  applicationId: string;
  token: string;
}

/** 遅延応答（deferred）したメッセージを確定させる。 */
export async function editOriginalResponse(
  ctx: RestContext,
  interaction: InteractionTarget,
  body: RESTPatchAPIInteractionOriginalResponseJSONBody,
  file?: { name: string; content: string },
): Promise<void> {
  let init: RequestInit = { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  if (file) {
    // Content-Type は boundary を含めて fetch が設定する
    const form = new FormData();
    form.set("payload_json", JSON.stringify({ ...body, attachments: [{ id: 0, filename: file.name }] }));
    form.set("files[0]", new Blob([file.content], { type: "text/plain; charset=utf-8" }), file.name);
    init = { body: form };
  }
  const response = await request(
    ctx,
    `${API}/webhooks/${interaction.applicationId}/${interaction.token}/messages/@original`,
    { method: "PATCH", ...init },
    { budgetMs: WRITE_BUDGET_MS, retryNotFound: true },
  );
  if (!response.ok) ctx.report({ title: "Failed to edit original response", cause: await describeResponse(response) });
}

/** 遅延応答した後に、元のメッセージを残したまま本人だけに知らせる。 */
export async function sendFollowup(ctx: RestContext, interaction: InteractionTarget, content: string): Promise<void> {
  const response = await request(
    ctx,
    `${API}/webhooks/${interaction.applicationId}/${interaction.token}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content, flags: MessageFlags.Ephemeral, allowed_mentions: { parse: [] } }),
    },
    { budgetMs: WRITE_BUDGET_MS, idempotent: false, retryNotFound: true },
  );
  if (!response.ok) ctx.report({ title: "Failed to send follow-up message", cause: await describeResponse(response) });
}
