import type { RESTPatchAPIInteractionOriginalResponseJSONBody } from "discord-api-types/v10";

const API = "https://discord.com/api/v10";
/** インタラクションは3秒以内に応答が必要なため、その前に打ち切る */
const GRANT_TIMEOUT_MS = 1800;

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
      signal: AbortSignal.timeout(GRANT_TIMEOUT_MS),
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
