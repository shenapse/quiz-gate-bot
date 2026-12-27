import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  alertMentions,
  gates,
  guildDepartures,
  guildSettings,
  packConfirmations,
  panels,
  quizPacks,
  quizSessions,
  type GuildDeparture,
} from "../db/schema";
import { DAY_MS } from "./retention";

/*
 * Bot が退出したサーバーのデータの整理。
 * 誤って削除しないことを最優先とし、予約が続いていることは、読み取った値ではなく、削除する SQL の中で毎回確認する。
 */

/** 退出を最初に確認してから削除するまでの日数。変えるときは README も直す */
export const DEPARTURE_DAYS = 30;

const jsonList = (ids: readonly string[]) => sql`(SELECT value FROM json_each(${JSON.stringify(ids)}))`;

/**
 * データが残っているサーバー。guild_id を持つ表を追加したら、ここと purgeGuild にも加える。
 * 受験は件数が多いため、索引を使ってサーバーごとに1行だけ読む。
 * D1 では1つの UNION に5つまでしか並べられないため、2つに分ける。組み込みパック（guild_id が NULL）は含まない。
 */
const KNOWN_GUILDS = sql`WITH RECURSIVE session_guilds(id) AS (
    SELECT MIN(guild_id) FROM quiz_sessions
    UNION ALL
    SELECT (SELECT MIN(guild_id) FROM quiz_sessions WHERE guild_id > session_guilds.id) FROM session_guilds WHERE id IS NOT NULL
  ), gate_guilds(id) AS (
    SELECT id FROM session_guilds WHERE id IS NOT NULL
    UNION SELECT guild_id FROM gates
    UNION SELECT guild_id FROM panels
  ), known(id) AS (
    SELECT id FROM gate_guilds
    UNION SELECT guild_id FROM quiz_packs WHERE guild_id IS NOT NULL
    UNION SELECT guild_id FROM pack_confirmations
    UNION SELECT guild_id FROM guild_settings
    UNION SELECT guild_id FROM alert_mentions
  )`;

/** 署名を確認できた操作があったサーバーの、削除の予約を取り消す。 */
export async function cancelDeparture(db: Db, guildId: string): Promise<void> {
  await db.delete(guildDepartures).where(eq(guildDepartures.guildId, guildId));
}

/** 参加を確認できたサーバーの予約を取り消す。予約を取り消した数を返す */
export async function cancelDepartures(db: Db, present: readonly string[]): Promise<number> {
  const canceled = await db
    .delete(guildDepartures)
    .where(sql`${guildDepartures.guildId} IN ${jsonList(present)}`)
    .returning({ departedAt: guildDepartures.departedAt });
  return canceled.filter(({ departedAt }) => departedAt).length;
}

/**
 * 個別に照会するサーバーを、最後に照会したのが古い順に選んで記録する。
 * 対象は、データがあるのに `present` になく、まだ退出を確認していないか、猶予が過ぎたもの。
 * 猶予の間は、一覧に戻ったかだけを確かめればよい。`present` は、参加しているサーバーのすべてでなければならない。
 */
export async function claimDepartures(db: Db, present: readonly string[], now: Date, limit: number): Promise<GuildDeparture[]> {
  // データがなくなったサーバーの記録は残さない
  await db.delete(guildDepartures).where(sql`${guildDepartures.guildId} NOT IN (${KNOWN_GUILDS} SELECT id FROM known)`);
  const claimed = await db.all<{ guildId: string; departedAt: number | null; checkedAt: number }>(sql`${KNOWN_GUILDS}
    INSERT INTO guild_departures (guild_id, checked_at)
    SELECT known.id, ${now.getTime()} FROM known LEFT JOIN guild_departures AS d ON d.guild_id = known.id
    WHERE known.id NOT IN ${jsonList(present)}
      AND (d.departed_at IS NULL OR d.departed_at <= ${now.getTime() - DEPARTURE_DAYS * DAY_MS})
    ORDER BY d.checked_at, known.id LIMIT ${limit}
    ON CONFLICT (guild_id) DO UPDATE SET checked_at = excluded.checked_at
    RETURNING guild_id AS guildId, departed_at AS departedAt, checked_at AS checkedAt`);
  return claimed.map(({ guildId, departedAt, checkedAt }) => ({
    guildId,
    departedAt: departedAt === null ? null : new Date(departedAt),
    checkedAt: new Date(checkedAt),
  }));
}

/** 照会できなかったサーバーを、次回に優先する。先に失敗したサーバーが、毎回ほかを妨げるのを防ぐ */
export async function releaseDepartures(db: Db, skipped: readonly string[], claimedAt: Date): Promise<void> {
  await db
    .update(guildDepartures)
    .set({ checkedAt: new Date(0) })
    .where(and(sql`${guildDepartures.guildId} IN ${jsonList(skipped)}`, eq(guildDepartures.checkedAt, claimedAt)));
}

/** 退出を確認したサーバーのデータの削除を予約する。照会を始めた後に操作があって記録が消えたものは、予約しない。 */
export async function scheduleDepartures(db: Db, absent: readonly string[], claimedAt: Date, now: Date): Promise<number> {
  const { meta } = await db
    .update(guildDepartures)
    .set({ departedAt: now })
    .where(
      and(
        sql`${guildDepartures.guildId} IN ${jsonList(absent)}`,
        isNull(guildDepartures.departedAt),
        eq(guildDepartures.checkedAt, claimedAt),
      ),
    );
  return meta.changes;
}

/** `sessions` は、先に削除した受験の数。`done` は、すべてのデータを削除したか */
export interface Purge {
  sessions: number;
  done: boolean;
}

/**
 * 猶予が過ぎたサーバーのデータをすべて削除する。退出を確認し直した直後に呼ぶこと。
 * `departure` を読み込んだ後に予約が取り消されたか、やり直されていれば、何も削除しない。
 * 件数が多くなりうる受験だけは、先に `sessionLimit` 件まで削除し、残りがあれば次回に続ける。
 * ほかのデータは1つのトランザクションで削除し、設定が一部だけ残ることはない。
 */
export async function purgeGuild(
  db: Db,
  { guildId, departedAt }: GuildDeparture,
  now: Date,
  sessionLimit: number,
): Promise<Purge> {
  const reserved = sql`EXISTS (SELECT 1 FROM guild_departures WHERE guild_id = ${guildId}
    AND departed_at = ${departedAt?.getTime() ?? null} AND departed_at <= ${now.getTime() - DEPARTURE_DAYS * DAY_MS})`;
  const guarded = (condition: SQL) => and(condition, reserved);

  const some = db.select({ id: quizSessions.id }).from(quizSessions).where(eq(quizSessions.guildId, guildId)).limit(sessionLimit);
  const { meta } = await db.delete(quizSessions).where(guarded(inArray(quizSessions.id, some)));
  if (meta.changes >= sessionLimit) return { sessions: meta.changes, done: false };

  const results = await db.batch([
    db.delete(quizSessions).where(guarded(eq(quizSessions.guildId, guildId))),
    // panel_posts は外部キーの cascade で削除される
    db.delete(gates).where(guarded(eq(gates.guildId, guildId))),
    db.delete(panels).where(guarded(eq(panels.guildId, guildId))),
    // questions も同じ。組み込みパックは guild_id が NULL のため、一致しない
    db.delete(quizPacks).where(guarded(eq(quizPacks.guildId, guildId))),
    db.delete(packConfirmations).where(guarded(eq(packConfirmations.guildId, guildId))),
    db.delete(guildSettings).where(guarded(eq(guildSettings.guildId, guildId))),
    db.delete(alertMentions).where(guarded(eq(alertMentions.guildId, guildId))),
    // ほかの文の条件になるため、最後に削除する
    db.delete(guildDepartures).where(guarded(eq(guildDepartures.guildId, guildId))),
  ]);
  return { sessions: meta.changes, done: results[7].meta.changes > 0 };
}
