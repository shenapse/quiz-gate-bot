import type {
  APIInteractionResponseCallbackData,
  APIRole,
  RESTPatchAPIInteractionOriginalResponseJSONBody,
} from "discord-api-types/v10";
import { UserFacingError } from "../errors";

const API = "https://discord.com/api/v10";
/** インタラクションは3秒以内に応答が必要なため、その前に打ち切る */
const REQUEST_TIMEOUT_MS = 1800;

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** ロールを付与する。成功なら null、失敗なら利用者向けの説明を返す。 */
export async function grantRole(
  fetch: Fetch,
  token: string,
  target: { guildId: string; userId: string; roleId: string },
): Promise<string | null> {
  let response: Response;
  try {
    response = await fetch(`${API}/guilds/${target.guildId}/members/${target.userId}/roles/${target.roleId}`, {
      method: "PUT",
      headers: { Authorization: `Bot ${token}`, "X-Audit-Log-Reason": "Quiz Gate passed" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    console.error("Role grant request failed", error);
    return "Discord could not be reached. Please wait a moment, then try again.";
  }
  if (response.ok) return null;

  console.error("Role grant rejected", response.status, await response.text().catch(() => ""));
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
export async function fetchRole(fetch: Fetch, token: string, guildId: string, roleId: string): Promise<APIRole | null> {
  try {
    const response = await fetch(`${API}/guilds/${guildId}/roles/${roleId}`, {
      headers: { Authorization: `Bot ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 404) return null;
    if (response.ok) return (await response.json()) as APIRole;
    console.error("Role fetch rejected", response.status, await response.text().catch(() => ""));
  } catch (error) {
    console.error("Role fetch failed", error);
  }
  throw new UserFacingError("The role's permissions could not be checked, so the change was not saved. Please wait a moment and try again.");
}

/** チャンネルにメッセージを投稿する。 */
export async function postMessage(
  fetch: Fetch,
  token: string,
  channelId: string,
  message: APIInteractionResponseCallbackData,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${API}/channels/${channelId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...message, allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    console.error("Message post failed", error);
    throw new UserFacingError("Could not confirm whether the message was posted. Check the channel and try again if it is not there.");
  }
  if (response.ok) return;

  console.error("Message post rejected", response.status, await response.text().catch(() => ""));
  if (response.status === 403) {
    throw new UserFacingError(
      `The bot cannot post in <#${channelId}>. Give it the View Channel, Send Messages and Embed Links permissions.`,
    );
  }
  throw new UserFacingError(`Could not post the panel (HTTP ${response.status}). Please wait a moment and try again.`);
}

/** 遅延応答（deferred）した ephemeral メッセージを確定させる。 */
export async function editOriginalResponse(
  fetch: Fetch,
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
  const response = await fetch(`${API}/webhooks/${interaction.applicationId}/${interaction.token}/messages/@original`, {
    method: "PATCH",
    ...init,
  });
  if (!response.ok) console.error("Failed to edit original response", response.status, await response.text().catch(() => ""));
}
