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
    return "Discordとの通信に失敗しました。少し待ってから再試行してください。";
  }
  if (response.ok) return null;

  console.error("Role grant rejected", response.status, await response.text().catch(() => ""));
  switch (response.status) {
    case 401:
      return "Botのトークンが正しく設定されていません。サーバー管理者へ連絡してください。";
    case 403:
      return "Botの権限が不足しています。Botに「ロールの管理」権限があり、Botのロールが付与対象より上にあるか、サーバー管理者に確認してもらってください。";
    case 404:
      return "付与するロールが見つかりません。削除された可能性があるため、サーバー管理者へ連絡してください。";
    case 429:
      return "Discordが混み合っています。少し待ってから再試行してください。";
    default:
      return `Discordでエラーが発生しました（${response.status}）。少し待ってから再試行してください。`;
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
  throw new UserFacingError("ロールの権限を確認できなかったため、変更を保存しませんでした。少し待ってから再度お試しください。");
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
    throw new UserFacingError("投稿の結果を確認できませんでした。チャンネルを確認し、投稿されていなければ再度お試しください。");
  }
  if (response.ok) return;

  console.error("Message post rejected", response.status, await response.text().catch(() => ""));
  if (response.status === 403) {
    throw new UserFacingError(
      `Botが <#${channelId}> に投稿できません。Botに「チャンネルを見る」「メッセージを送信」「埋め込みリンク」の権限を付けてください。`,
    );
  }
  throw new UserFacingError(`パネルを投稿できませんでした（HTTP ${response.status}）。少し待ってから再度お試しください。`);
}

/** 遅延応答（deferred）した ephemeral メッセージを確定させる。 */
export async function editOriginalResponse(
  fetch: Fetch,
  interaction: { applicationId: string; token: string },
  body: RESTPatchAPIInteractionOriginalResponseJSONBody,
): Promise<void> {
  const response = await fetch(`${API}/webhooks/${interaction.applicationId}/${interaction.token}/messages/@original`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) console.error("Failed to edit original response", response.status, await response.text().catch(() => ""));
}
