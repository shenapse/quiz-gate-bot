import type {
  APIInteractionResponseCallbackData,
  APIRole,
  RESTPatchAPIInteractionOriginalResponseJSONBody,
} from "discord-api-types/v10";
import { UserFacingError } from "../errors";
import type { HandlerContext } from "../handlers/context";
import { isDangerousRole } from "./role-permissions";

const API = "https://discord.com/api/v10";
/** インタラクションは3秒以内に応答が必要なため、その前に打ち切る */
const REQUEST_TIMEOUT_MS = 1800;
/** ロールの確認と付与を合わせた制限時間 */
const GRANT_TIMEOUT_MS = 2200;

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

type RestContext = Pick<HandlerContext, "env" | "fetch" | "report">;

const authorization = (ctx: Pick<RestContext, "env">) => ({ Authorization: `Bot ${ctx.env.DISCORD_BOT_TOKEN}` });

const UNKNOWN_MEMBER = 10007;

const describeResponse = async (response: Response) => `HTTP ${response.status}: ${await response.text().catch(() => "")}`;

const requestRole = (ctx: RestContext, guildId: string, roleId: string, signal: AbortSignal): Promise<Response> =>
  ctx.fetch(`${API}/guilds/${guildId}/roles/${roleId}`, { headers: authorization(ctx), signal });

/**
 * ロールを付与する。成功なら null、失敗なら利用者向けの説明を返す。
 * ロールの権限はゲートの作成後にも変わるため、付与の直前に確認し、確認できなければ付与しない。
 */
export async function grantRole(
  ctx: RestContext,
  target: { guildId: string; userId: string; roleId: string },
): Promise<string | null> {
  const signal = AbortSignal.timeout(GRANT_TIMEOUT_MS);
  let response: Response;
  try {
    response = await requestRole(ctx, target.guildId, target.roleId, signal);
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
      response = await ctx.fetch(`${API}/guilds/${target.guildId}/members/${target.userId}/roles/${target.roleId}`, {
        method: "PUT",
        headers: { ...authorization(ctx), "X-Audit-Log-Reason": "Quiz Gate passed" },
        signal,
      });
    }
  } catch (error) {
    ctx.report({ title: "Role grant request failed", cause: error });
    return "Discord could not be reached. Please wait a moment, then try again.";
  }
  if (response.ok) return null;

  const cause = await describeResponse(response);
  // 受験者が退出しただけの 404 は、スタッフが対応することがない
  const needsStaff =
    response.status === 403 || (response.status === 404 && !new RegExp(`"code":\\s*${UNKNOWN_MEMBER}\\b`).test(cause));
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

/** ロールの現在の情報を取得する。削除済みなら null。 */
export async function fetchRole(ctx: RestContext, guildId: string, roleId: string): Promise<APIRole | null> {
  try {
    const response = await requestRole(ctx, guildId, roleId, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    if (response.status === 404) return null;
    if (response.ok) return (await response.json()) as APIRole;
    ctx.report({ title: "Role fetch rejected", cause: await describeResponse(response) });
  } catch (error) {
    ctx.report({ title: "Role fetch failed", cause: error });
  }
  throw new UserFacingError("The role's permissions could not be checked, so the change was not saved. Please wait a moment and try again.");
}

/** チャンネルへの投稿だけを行う。`allowed_mentions` を指定しない限り誰にもメンションしない。 */
export const sendMessage = (
  ctx: Pick<RestContext, "env" | "fetch">,
  channelId: string,
  message: APIInteractionResponseCallbackData,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> =>
  ctx.fetch(`${API}/channels/${channelId}/messages`, {
    method: "POST",
    headers: { ...authorization(ctx), "Content-Type": "application/json" },
    body: JSON.stringify({ allowed_mentions: { parse: [] }, ...message }),
    signal: AbortSignal.timeout(timeoutMs),
  });

/** 操作者の指示でチャンネルにメッセージを投稿する。失敗は操作者に伝える。 */
export async function postMessage(
  ctx: RestContext,
  channelId: string,
  message: APIInteractionResponseCallbackData,
): Promise<void> {
  let response: Response;
  try {
    response = await sendMessage(ctx, channelId, message);
  } catch (error) {
    ctx.report({ title: "Message post failed", cause: error });
    throw new UserFacingError("Could not confirm whether the message was posted. Check the channel and try again if it is not there.");
  }
  if (response.ok) return;

  ctx.report({ title: "Message post rejected", cause: `Channel ${channelId}\n${await describeResponse(response)}` });
  if (response.status === 403) {
    throw new UserFacingError(
      `The bot cannot post in <#${channelId}>. Give it the View Channel, Send Messages and Embed Links permissions.`,
    );
  }
  throw new UserFacingError(`Could not post the message (HTTP ${response.status}). Please wait a moment and try again.`);
}

/** 遅延応答（deferred）した ephemeral メッセージを確定させる。 */
export async function editOriginalResponse(
  ctx: RestContext,
  interaction: { applicationId: string; token: string },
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
  const response = await ctx.fetch(`${API}/webhooks/${interaction.applicationId}/${interaction.token}/messages/@original`, {
    method: "PATCH",
    ...init,
  });
  if (!response.ok) ctx.report({ title: "Failed to edit original response", cause: await describeResponse(response) });
}
