import type { Db } from "./db/client";
import { incidentMessage } from "./discord/messages";
import { sendMessage, type Fetch } from "./discord/rest";
import type { Env } from "./env";
import { claimMention, getLogSettings, releaseMention } from "./services/settings";

export interface Incident {
  title: string;
  /** 発生した例外や Discord の応答 */
  cause?: unknown;
  /** サーバースタッフの対応が必要な重大エラー。担当ロールにメンションする。 */
  critical?: {
    /** 同じ問題かどうかを見分けるキー。メンションの間引きに使う */
    key: string;
    /** 依頼する対応 */
    action: string;
  };
}

export type Report = (incident: Incident) => void;

interface ReporterContext {
  env: Env;
  db: Db;
  fetch: Fetch;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  waitUntil: (task: Promise<unknown>) => void;
}

/** SQL のパラメーター（クイズの正解など）を含みうる外側のメッセージを避け、根本原因だけを取り出す */
export function describeCause(cause: unknown): string {
  let root = cause;
  while (root instanceof Error && root.cause instanceof Error) root = root.cause;
  return root instanceof Error ? `${root.name}: ${root.message}` : String(root ?? "");
}

async function post(ctx: ReporterContext, guildId: string, userId: string | undefined, incident: Incident): Promise<void> {
  const { critical } = incident;
  const { logChannelId, alertRoleId } = await getLogSettings(ctx.db, guildId);
  if (!logChannelId) return;

  const mention = critical && alertRoleId && (await claimMention(ctx.db, guildId, critical.key, ctx.now())) ? alertRoleId : null;
  try {
    const message = incidentMessage({
      title: incident.title,
      detail: describeCause(incident.cause),
      action: critical?.action,
      userId,
      mention,
      at: ctx.now(),
    });
    const response = await sendMessage(ctx, logChannelId, message);
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  } catch (error) {
    if (critical && mention) await releaseMention(ctx.db, guildId, critical.key);
    throw error;
  }
}

/** エラーを Workers のログと、サーバーで設定されたログチャンネルに残す。応答は待たせない。 */
export function createReporter(ctx: ReporterContext, guildId: string | undefined, userId: string | undefined): Report {
  return (incident) => {
    console.error(incident.title, incident.cause);
    if (!guildId) return;
    ctx.waitUntil(
      post(ctx, guildId, userId, incident).catch((error) => console.error("Failed to post to the log channel", error)),
    );
  };
}
