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

export type HttpContext = Pick<HandlerContext, "env" | "fetch" | "now" | "sleep">;
type RestContext = HttpContext & Pick<HandlerContext, "report">;

/** `max` 回を超える通信を、送らずに失敗させる */
export function limitRequests<T extends HttpContext>(ctx: T, max: number): { ctx: T; remaining: () => number } {
  let remaining = max;
  return {
    ctx: {
      ...ctx,
      fetch: async (input, init) => {
        if (remaining <= 0) throw new Error("The request limit of this run was reached");
        remaining--;
        return ctx.fetch(input, init);
      },
    },
    remaining: () => remaining,
  };
}

const authorization = (ctx: Pick<HttpContext, "env">) => ({ Authorization: `Bot ${ctx.env.DISCORD_BOT_TOKEN}` });

const UNKNOWN_MEMBER = 10007;

/** Discord がないと答えたもの */
export type Missing = "channel" | "message";
const MISSING: Partial<Record<number, Missing>> = { 10003: "channel", 10008: "message" };

/** 投稿かチャンネルがないという応答か。経路の誤りや中継の障害でも起きる一般的な 404 と区別するため、エラーコードで判断する */
export async function missingOf(response: Response): Promise<Missing | null> {
  if (response.status !== 404) return null;
  const body = (await response.json().catch(() => null)) as { code?: unknown } | null;
  return typeof body?.code === "number" ? (MISSING[body.code] ?? null) : null;
}

const hasCode = (description: string, code: number) => new RegExp(`"code":\\s*${code}\\b`).test(description);

export const describeResponse = async (response: Response) => `HTTP ${response.status}: ${await response.text().catch(() => "")}`;

interface RequestOptions {
  /** 再試行と待機を含めた制限時間 */
  budgetMs: number;
  /** この時刻（ミリ秒）以降は、`budgetMs` が残っていても、最初の1回も含めて送らない */
  deadline?: number;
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
  { budgetMs, deadline = Infinity, idempotent = true, retryNotFound = false, onUncertain }: RequestOptions,
): Promise<Response> {
  const end = Math.min(ctx.now().getTime() + budgetMs, deadline);
  const remaining = () => end - ctx.now().getTime();
  let response: Response | undefined;
  let failure: unknown = new Error("The time limit passed before the request could be sent");
  for (let attempt = 1; ; attempt++) {
    // 待機が予定より長引くこともあるため、送る直前に毎回確認する。前の応答の本文は破棄済みだが、状態コードは使える
    if (remaining() <= 0) {
      if (response) return response;
      throw failure;
    }
    response = undefined;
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

export const get = (ctx: HttpContext, path: string, deadline?: number): Promise<Response> =>
  request(ctx, `${API}${path}`, { headers: authorization(ctx) }, { budgetMs: READ_BUDGET_MS, deadline });

const requestRole = (ctx: HttpContext, guildId: string, roleId: string) => get(ctx, `/guilds/${guildId}/roles/${roleId}`);

/** メンバーの現在のロールを取得する。確認できなければ null。 */
export async function fetchMemberRoles(ctx: HttpContext, guildId: string, userId: string): Promise<string[] | null> {
  try {
    const response = await get(ctx, `/guilds/${guildId}/members/${userId}`);
    return response.ok ? (((await response.json()) as Partial<APIGuildMember>).roles ?? null) : null;
  } catch {
    return null;
  }
}

/** ロールの現在の情報を id ごとに読み取る。削除済みのものは含まない。1つならそのロールだけ、複数なら一覧を1回で取得する。 */
async function readRolesById(ctx: HttpContext, guildId: string, ids: readonly string[]): Promise<Map<string, APIRole> | Response> {
  if (ids.length === 0) return new Map();
  const [only] = ids;
  const response = await (ids.length === 1 ? requestRole(ctx, guildId, only!) : get(ctx, `/guilds/${guildId}/roles`));
  if (ids.length === 1 && response.status === 404) return new Map();
  if (!response.ok) return response;
  if (ids.length === 1) return new Map([[only!, (await response.json()) as APIRole]]);
  return new Map(((await response.json()) as APIRole[]).filter(({ id }) => ids.includes(id)).map((role) => [role.id, role]));
}

/** `fail` は、不合格になった人への付与。`grant`（合格者への付与）と違い、後から再試行できない */
export type RoleOperation = "grant" | "remove" | "fail";

/** `stop` は、ほかのロールでも同じ失敗になる見込みで、続けて試さないほうがよいこと */
export interface RoleFailure {
  /** 利用者向けの説明 */
  reason: string;
  stop: boolean;
}

const OPERATIONS = {
  grant: {
    title: "Role grant",
    method: "PUT",
    audit: "Quiz Gate passed",
    notAllowed: "The bot isn't allowed to give out this role.",
    impact: (role: string) => `Members who pass cannot receive ${role}`,
    refusal: "give it out",
    never: "gives out",
    deleted: "The role to grant",
    setting: "**Title & roles** of the gate",
  },
  remove: {
    title: "Role removal",
    method: "DELETE",
    audit: "Quiz Gate passed: replaced role",
    notAllowed: "The bot isn't allowed to remove this role.",
    impact: (role: string) => `Members who pass keep ${role}`,
    refusal: "remove it",
    never: "removes",
    deleted: "The role to remove",
    setting: "**Title & roles** of the gate",
  },
  fail: {
    title: "Role grant on failure",
    method: "PUT",
    audit: "Quiz Gate not passed",
    notAllowed: "The bot isn't allowed to give out this role.",
    impact: (role: string) => `Members who don't pass cannot receive ${role}`,
    refusal: "give it out",
    never: "gives out",
    deleted: "The role to give on failure",
    setting: "**Quiz settings** → **On failure** of the gate",
  },
} as const;

/** 一時的な失敗のときの案内 */
const nextStep = (operation: RoleOperation) =>
  operation === "fail" ? "Please let a server admin know." : "Please wait a moment, then try again.";

const unreachable = (operation: RoleOperation): RoleFailure => ({
  reason: `Discord could not be reached. ${nextStep(operation)}`,
  stop: true,
});

/** 付与・解除の失敗を報告し、利用者向けの説明を返す。`roleId` はロールの一覧の取得に失敗したとき null */
async function explainRoleFailure(
  ctx: RestContext,
  operation: RoleOperation,
  roleId: string | null,
  response: Response,
): Promise<RoleFailure> {
  const { title, impact, notAllowed, deleted, setting } = OPERATIONS[operation];
  const { status } = response;
  const cause = await describeResponse(response);
  // 受験者が退出しただけの 404 は、スタッフが対応することがない
  const memberLeft = status === 404 && hasCode(cause, UNKNOWN_MEMBER);
  const needsStaff = roleId !== null && (status === 403 || (status === 404 && !memberLeft));
  ctx.report({
    title: `${title} rejected`,
    cause,
    ...(needsStaff && {
      critical: {
        key: `${operation}:${roleId}`,
        action:
          status === 403
            ? `${impact(`<@&${roleId}>`)}. Give the bot Manage Roles and move its role above that role.`
            : `${deleted} (\`${roleId}\`) no longer exists. Choose another role under ${setting}.`,
      },
    }),
  });
  if (memberLeft) return { reason: "The member is no longer in this server.", stop: true };
  switch (status) {
    case 401:
      return { reason: "There is a problem with the bot's setup. Please let a server admin know.", stop: true };
    case 403:
      return {
        reason: `${notAllowed} Please let a server admin know.\n-# Admins: check that the bot has Manage Roles and that its role is above this one.`,
        stop: false,
      };
    case 404:
      return { reason: "This role no longer exists. Please let a server admin know.", stop: false };
    case 429:
      return { reason: `Discord is busy. ${nextStep(operation)}`, stop: true };
    default:
      return { reason: `Discord returned an error (${status}). ${nextStep(operation)}`, stop: status >= 500 };
  }
}

/** 付与・解除の前に、対象のロールの現在の情報を取得する。確認できなければ、付与も解除もしない。 */
export async function loadTargetRoles(
  ctx: RestContext,
  operation: RoleOperation,
  guildId: string,
  ids: readonly string[],
): Promise<Map<string, APIRole> | RoleFailure> {
  try {
    const roles = await readRolesById(ctx, guildId, ids);
    return roles instanceof Map ? roles : await explainRoleFailure(ctx, operation, ids.length === 1 ? ids[0]! : null, roles);
  } catch (error) {
    ctx.report({ title: `${OPERATIONS[operation].title} request failed`, cause: error });
    return unreachable(operation);
  }
}

/**
 * ロールを1つだけ付与または解除する。成功なら null。ほかのロールには影響しない。
 * ロールの権限はゲートの作成後にも変わるため、直前に取得した `role`（削除済みなら undefined）で確認する。
 * `deadline`（ミリ秒の時刻）以降は、再試行も含めて変更を送らない。
 */
export async function changeRole(
  ctx: RestContext,
  operation: RoleOperation,
  target: { guildId: string; userId: string; roleId: string },
  role: APIRole | undefined,
  deadline: number,
): Promise<RoleFailure | null> {
  const { guildId, userId, roleId } = target;
  const { title, method, audit, impact, refusal, never, setting } = OPERATIONS[operation];
  if (!role) return explainRoleFailure(ctx, operation, roleId, new Response("Unknown Role", { status: 404 }));

  let uncertain = false;
  /** 結果が分からなかった変更が、実際には成功していたか */
  const wentThrough = async () => {
    const held = uncertain ? await fetchMemberRoles(ctx, guildId, userId) : null;
    return held !== null && held.includes(roleId) === (operation !== "remove");
  };
  let response: Response;
  try {
    const dangerous = isDangerousRole(role);
    if (dangerous || roleId === guildId || role.managed) {
      const problem = dangerous ? "has admin or moderation permissions" : "is @everyone or managed by an integration";
      ctx.report({
        title: `${title} blocked`,
        cause: `The role ${problem}.`,
        critical: {
          key: `${operation}:${roleId}`,
          action: `${impact(`<@&${roleId}>`)}, because the bot never ${never} ${dangerous ? "roles with admin or moderation permissions. Remove those permissions from the role, or choose" : "such roles. Choose"} another role under ${setting}.`,
        },
      });
      return { reason: `This role ${problem}, so the bot can't ${refusal}. Please let a server admin know.`, stop: false };
    }
    response = await request(
      ctx,
      `${API}/guilds/${guildId}/members/${userId}/roles/${roleId}`,
      { method, headers: { ...authorization(ctx), "X-Audit-Log-Reason": audit } },
      { budgetMs: WRITE_BUDGET_MS, deadline, onUncertain: () => (uncertain = true) },
    );
  } catch (error) {
    if (await wentThrough()) return null;
    ctx.report({ title: `${title} request failed`, cause: error });
    return unreachable(operation);
  }
  if (response.ok || (await wentThrough())) return null;
  return explainRoleFailure(ctx, operation, roleId, response);
}

const MODERATIONS = {
  kick: { title: "Kick", method: "DELETE", path: "members", verb: "kick", past: "kicked", permission: "Kick Members" },
  ban: { title: "Ban", method: "PUT", path: "bans", verb: "ban", past: "banned", permission: "Ban Members" },
} as const;

/** `left` は、先に退出していて、キックする必要がなかったこと */
export type ModerationResult = { status: "done" | "left" } | { status: "failed"; /** 利用者向けの説明 */ reason: string };

/** メンバーをサーバーから外す。失敗は報告し、例外は投げない。どちらも、結果が分からないまま再送しても同じ状態になる。 */
async function moderate(
  ctx: RestContext,
  action: keyof typeof MODERATIONS,
  guildId: string,
  userId: string,
  reason: string,
): Promise<ModerationResult> {
  const { title, method, path, verb, past, permission } = MODERATIONS[action];
  const failed = (problem: string): ModerationResult => ({ status: "failed", reason: `${problem} Please let a server admin know.` });
  const target = `/guilds/${guildId}/${path}/${userId}`;
  let uncertain = false;
  /** 結果が分からなかった操作が、実際には成功していたか */
  const wentThrough = async () => {
    if (!uncertain) return false;
    try {
      const response = await get(ctx, target);
      return action === "ban" ? response.ok : response.status === 404 && hasCode(await describeResponse(response), UNKNOWN_MEMBER);
    } catch {
      return false;
    }
  };
  let response: Response;
  try {
    response = await request(
      ctx,
      `${API}${target}`,
      {
        method,
        // ヘッダーには ASCII 以外の文字を入れられない
        headers: { ...authorization(ctx), "X-Audit-Log-Reason": encodeURIComponent(reason), ...(action === "ban" && { "Content-Type": "application/json" }) },
        // 過去のメッセージは消さない
        ...(action === "ban" && { body: JSON.stringify({ delete_message_seconds: 0 }) }),
      },
      { budgetMs: WRITE_BUDGET_MS, onUncertain: () => (uncertain = true) },
    );
  } catch (error) {
    if (await wentThrough()) return { status: "done" };
    ctx.report({ title: `${title} request failed`, cause: error });
    return failed("Discord could not be reached.");
  }
  if (response.ok || (await wentThrough())) return { status: "done" };

  const { status } = response;
  const cause = await describeResponse(response);
  // 受験者が先に退出しただけなら、スタッフが対応することがない
  if (action === "kick" && status === 404 && hasCode(cause, UNKNOWN_MEMBER)) return { status: "left" };
  ctx.report({
    title: `${title} rejected`,
    cause,
    ...(status === 403 && {
      critical: {
        key: action,
        action: `Members who don't pass are not ${past}. Give the bot ${permission} and move its role above the roles of members who take the quiz. The bot can never ${verb} the server owner, or members whose highest role is not below its own.`,
      },
    }),
  });
  switch (status) {
    case 401:
      return failed("There is a problem with the bot's setup.");
    case 403:
      return failed(`The bot isn't allowed to ${verb} this member.`);
    case 404:
      return failed("Discord could not find this member.");
    case 429:
      return failed("Discord is busy.");
    default:
      return failed(`Discord returned an error (${status}).`);
  }
}

/** メンバーをサーバーからキックする。`reason` はサーバーの監査ログに残す理由 */
export const kickMember = (ctx: RestContext, guildId: string, userId: string, reason: string): Promise<ModerationResult> =>
  moderate(ctx, "kick", guildId, userId, reason);

/** メンバーをサーバーからBANする。過去のメッセージは消さない。`reason` はサーバーの監査ログに残す理由 */
export const banMember = (ctx: RestContext, guildId: string, userId: string, reason: string): Promise<ModerationResult> =>
  moderate(ctx, "ban", guildId, userId, reason);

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

/** ロールの現在の情報を id ごとに取得する。削除済みのものは含まない。 */
export async function fetchRolesById(ctx: RestContext, guildId: string, ids: readonly string[]): Promise<Map<string, APIRole>> {
  if (ids.length > 1) {
    const roles = await fetchRoles(ctx, guildId);
    return new Map(roles.filter(({ id }) => ids.includes(id)).map((role) => [role.id, role]));
  }
  const role = ids[0] && (await readRoles<APIRole>(ctx, () => requestRole(ctx, guildId, ids[0]!)));
  return new Map(role ? [[ids[0]!, role]] : []);
}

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

/** `gone` は、メッセージかチャンネルがないと Discord が答えたこと */
export type EditResult = { status: "updated" } | { status: "gone"; missing: Missing } | { status: "failed"; cause: string };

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
    const missing = await missingOf(response.clone());
    return missing ? { status: "gone", missing } : { status: "failed", cause: await describeResponse(response) };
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
