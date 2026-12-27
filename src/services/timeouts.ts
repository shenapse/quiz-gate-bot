import { and, asc, eq, gt, sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/client";
import { gates, guildSettings, quizSessions, type Gate, type QuizSession } from "../db/schema";
import { ATTEMPT_DAYS, cutoff } from "./retention";

/** 開始後にゲートの設定が変わっていない受験。`updated_at` は、revision を増やさない旧バージョンの Worker による変更も検出する */
export const gateUnchanged = sql`EXISTS (
    SELECT 1 FROM ${gates}
    WHERE ${gates.id} = ${quizSessions.gateId}
      AND ${gates.revision} = ${quizSessions.gateRevision}
      AND ${gates.updatedAt} <= ${quizSessions.startedAt}
  )`;

/**
 * `where` に当てはまる受験のうち、制限時間の期限を迎えたものを、期限の時刻に不合格になったものとして終了する。
 * 期限より前にゲートの設定が変わって無効になったものは対象にしない（設定を変えるときは、直前にこれを実行する）。
 * 期限後の最初の操作、設定の変更、統計の表示、定期整理のどれか早いもので実行され、終了するのは1回だけ。
 */
export const settleTimedOut = (db: Db, now: Date, where: SQL | undefined) =>
  db
    .update(quizSessions)
    .set({
      status: "failed",
      endReason: "timed_out",
      finishedAt: sql`${quizSessions.expiresAt}`,
      // 終了させた処理が途中で止まっても投稿できるよう、終了と同時に残す
      timeoutLogPending: sql`${quizSessions.isPreview} = 0 AND EXISTS (
        SELECT 1 FROM ${guildSettings}
        WHERE ${guildSettings.guildId} = ${quizSessions.guildId} AND ${guildSettings.attemptLogChannelId} IS NOT NULL
      )`,
    })
    .where(
      and(where, sql`${quizSessions.status} = 'in_progress' AND ${quizSessions.expiresAt} <= ${now.getTime()} AND ${gateUnchanged}`),
    );

/** ゲートの本番の受験のうち、期限を迎えたものを終了する。`userId` を渡すと、その人のものだけ */
export const settleGateTimeouts = (db: Db, gate: Pick<Gate, "guildId" | "id">, now: Date, userId?: string) =>
  settleTimedOut(
    db,
    now,
    and(
      eq(quizSessions.guildId, gate.guildId),
      eq(quizSessions.gateId, gate.id),
      userId === undefined ? undefined : eq(quizSessions.userId, userId),
      sql`${quizSessions.isPreview} = 0`,
    ),
  );

/** 合否のログに載せる、受験の内容。容量の大きい問題と回答は含めない */
const loggedColumns = {
  id: quizSessions.id,
  userId: quizSessions.userId,
  gateId: quizSessions.gateId,
  gateRevision: quizSessions.gateRevision,
  status: quizSessions.status,
  endReason: quizSessions.endReason,
  score: quizSessions.score,
  total: quizSessions.total,
  currentIndex: quizSessions.currentIndex,
  finishedAt: quizSessions.finishedAt,
};
export type LoggedSession = Pick<QuizSession, keyof typeof loggedColumns>;

export interface TimeoutLogBatch {
  guildId: string;
  channelId: string;
  timeouts: { session: LoggedSession; gate: Gate | null }[];
}

/**
 * 合否のログにまだ投稿していない時間切れを、古い順に投稿1件分ずつまとめ、投稿する権利を得て返す。
 * 重複を避けるため投稿の前に記録を消す。ログがオフになっていれば、投稿せずに記録だけを消す。
 * 受験の記録の保持期間が過ぎたものは、整理が遅れて残っていても投稿しない。
 */
export async function claimTimeoutLogs(
  db: Db,
  { now, sessionIds, maxBatches, batchSize }: { now: Date; sessionIds?: string[]; maxBatches: number; batchSize: number },
): Promise<TimeoutLogBatch[]> {
  const pending = await db
    .select({ session: loggedColumns, guildId: quizSessions.guildId, gate: gates, channelId: guildSettings.attemptLogChannelId })
    .from(quizSessions)
    .leftJoin(gates, eq(gates.id, quizSessions.gateId))
    .leftJoin(guildSettings, eq(guildSettings.guildId, quizSessions.guildId))
    .where(
      and(
        // 部分インデックスを使えるよう、schema.ts と同じ形にする
        sql`${quizSessions.timeoutLogPending} = 1`,
        gt(quizSessions.finishedAt, cutoff(now, ATTEMPT_DAYS)),
        sessionIds && sql`${quizSessions.id} IN (SELECT value FROM json_each(${JSON.stringify(sessionIds)}))`,
      ),
    )
    .orderBy(asc(quizSessions.finishedAt))
    .limit(maxBatches * batchSize);

  const batches: TimeoutLogBatch[] = [];
  const ids: string[] = [];
  for (const { session, guildId, gate, channelId } of pending) {
    if (channelId) {
      let batch = batches.find((b) => b.guildId === guildId && b.timeouts.length < batchSize);
      if (!batch) {
        if (batches.length >= maxBatches) continue;
        batches.push((batch = { guildId, channelId, timeouts: [] }));
      }
      batch.timeouts.push({ session, gate });
    }
    ids.push(session.id);
  }
  if (ids.length === 0) return [];

  const claimed = await db
    .update(quizSessions)
    .set({ timeoutLogPending: false })
    .where(
      and(sql`${quizSessions.timeoutLogPending} = 1`, sql`${quizSessions.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`),
    )
    .returning({ id: quizSessions.id });
  const mine = new Set(claimed.map(({ id }) => id));
  return batches
    .map((batch) => ({ ...batch, timeouts: batch.timeouts.filter(({ session }) => mine.has(session.id)) }))
    .filter(({ timeouts }) => timeouts.length > 0);
}
