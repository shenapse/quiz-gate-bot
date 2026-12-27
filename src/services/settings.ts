import { and, eq, lte } from "drizzle-orm";
import type { Db } from "../db/client";
import { alertMentions, guildSettings, type GuildSettings } from "../db/schema";

export type LogSettings = Pick<GuildSettings, "logChannelId" | "alertRoleId" | "attemptLogChannelId" | "adminLogChannelId">;

const toLogSettings = (settings: GuildSettings | undefined): LogSettings => ({
  logChannelId: settings?.logChannelId ?? null,
  alertRoleId: settings?.alertRoleId ?? null,
  attemptLogChannelId: settings?.attemptLogChannelId ?? null,
  adminLogChannelId: settings?.adminLogChannelId ?? null,
});

/** 同じ問題で受験者ごとにメンションが飛び続けるのを防ぐ間隔 */
export const MENTION_INTERVAL_MS = 60 * 60 * 1000;

export async function getLogSettings(db: Db, guildId: string): Promise<LogSettings> {
  return toLogSettings(await db.query.guildSettings.findFirst({ where: eq(guildSettings.guildId, guildId) }));
}

/** 指定した項目だけを変更し、同じ時点の変更前と変更後の設定を返す。 */
export async function updateLogSettings(
  db: Db,
  guildId: string,
  changes: Partial<LogSettings>,
  now: Date,
): Promise<{ before: LogSettings; after: LogSettings }> {
  const [[before], [after]] = await db.batch([
    db.select().from(guildSettings).where(eq(guildSettings.guildId, guildId)),
    db
      .insert(guildSettings)
      .values({ ...changes, guildId, updatedAt: now })
      .onConflictDoUpdate({ target: guildSettings.guildId, set: { ...changes, updatedAt: now } })
      .returning(),
  ]);
  return { before: toLogSettings(before), after: toLogSettings(after) };
}

/** メンションしてよければ記録して true。同じ問題で最近メンション済みなら false。 */
export async function claimMention(db: Db, guildId: string, key: string, now: Date): Promise<boolean> {
  const claimed = await db
    .insert(alertMentions)
    .values({ guildId, key, mentionedAt: now })
    .onConflictDoUpdate({
      target: [alertMentions.guildId, alertMentions.key],
      set: { mentionedAt: now },
      setWhere: lte(alertMentions.mentionedAt, new Date(now.getTime() - MENTION_INTERVAL_MS)),
    })
    .returning();
  return claimed.length > 0;
}

/** 投稿できなかったメンションを取り消し、次の発生時に改めて通知できるようにする。 */
export async function releaseMention(db: Db, guildId: string, key: string): Promise<void> {
  await db.delete(alertMentions).where(and(eq(alertMentions.guildId, guildId), eq(alertMentions.key, key)));
}
