import { and, asc, lte, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { Db } from "../db/client";
import { alertMentions, packConfirmations, panelPosts, quizSessions } from "../db/schema";
import { describeCause } from "../report";
import { PANEL_POST_INTERVAL_MS } from "./gates";
import { CONFIRMATION_TTL_MS } from "./pack-changes";
import { ATTEMPT_DAYS, cutoff, DAY_MS, DETAILS_DAYS } from "./retention";
import { MENTION_INTERVAL_MS } from "./settings";
import { gateUnchanged, settleTimedOut } from "./timeouts";

/** 1回の実行で使うクエリ数の上限。続けて行う時間切れのログの投稿と合わせて、Workers の無料プランの上限（50）に収める */
const MAX_QUERIES = 40;

interface CleanupTask {
  name: string;
  /** 1回のクエリで処理する件数 */
  batchSize: number;
  /** 古いものから batchSize 件までを処理する */
  run: () => Promise<D1Result>;
}

/** `time` が `until` 以前の行を、古い順に `limit` 件まで選ぶ条件。`index` は、使えるインデックスが複数あるときに指定する */
const oldest = (time: SQLiteColumn, until: Date, limit: number, filter?: SQL, index?: string): SQL =>
  sql`rowid IN (SELECT rowid FROM ${time.table}${index ? sql` INDEXED BY ${sql.identifier(index)}` : sql``} WHERE ${and(filter, lte(time, until))} ORDER BY ${asc(time)} LIMIT ${limit})`;

function cleanupTasks(db: Db, now: Date): CleanupTask[] {
  const before = (ms: number) => new Date(now.getTime() - ms);
  const task = (name: string, batchSize: number, run: (limit: number) => Promise<D1Result>): CleanupTask => ({
    name,
    batchSize,
    run: () => run(batchSize),
  });
  // 部分インデックスを使えるよう、quiz_sessions の条件は schema.ts と同じ形にし、値をパラメータにしない
  const temporary = sql`(${quizSessions.isPreview} = 1 OR ${quizSessions.status} = 'in_progress')`;
  const timed = sql`${quizSessions.isPreview} = 0 AND ${quizSessions.status} = 'in_progress' AND ${gateUnchanged}`;
  const finished = sql`${quizSessions.isPreview} = 0 AND ${quizSessions.status} <> 'in_progress'`;
  const withDetails = sql`${finished} AND ${quizSessions.detailsClearedAt} IS NULL`;

  return [
    // 期限の後に操作がなかった本番の受験。不合格として残すため、削除より先に終了する
    task("timedOutAttempts", 100, async (limit) => settleTimedOut(db, now, oldest(quizSessions.expiresAt, now, limit, timed))),
    // 続けられなくなった受験と、プレビュー・for fun。時間切れで終了するのを待っているものは除く
    task("expiredSessions", 100, async (limit) =>
      db.delete(quizSessions).where(oldest(quizSessions.startedAt, before(DAY_MS), limit, and(temporary, sql`NOT (${quizSessions.expiresAt} IS NOT NULL AND ${timed})`))),
    ),
    // 保持期間が過ぎた本番の受験。すぐに消えるものの問題と回答を先に消去しないよう、次の整理より前に置く
    task("expiredAttempts", 100, async (limit) =>
      db.delete(quizSessions).where(oldest(quizSessions.finishedAt, cutoff(now, ATTEMPT_DAYS), limit, finished)),
    ),
    // 統計・履歴・待機・ロールの付与に使う列は、記録ごと削除するまで残す
    task("clearedDetails", 100, async (limit) =>
      db
        .update(quizSessions)
        .set({ questionsSnapshot: [], answers: [], detailsClearedAt: now })
        // retention_idx では、保持期間中の消去済みの行を毎回読み飛ばすことになる
        .where(oldest(quizSessions.finishedAt, cutoff(now, DETAILS_DAYS), limit, withDetails, "quiz_sessions_details_idx")),
    ),
    // アップロードされたファイルを含み、1件が大きい
    task("packConfirmations", 20, async (limit) =>
      db.delete(packConfirmations).where(oldest(packConfirmations.createdAt, before(CONFIRMATION_TTL_MS), limit)),
    ),
    // 次の2つは連打や通知の間引きの記録で、間隔が過ぎれば、ないのと同じに扱われる
    task("alertMentions", 100, async (limit) =>
      db.delete(alertMentions).where(oldest(alertMentions.mentionedAt, before(MENTION_INTERVAL_MS), limit)),
    ),
    task("panelPosts", 100, async (limit) =>
      // 記録できなかった投稿があることは、ゲートを自動で削除しない根拠として残す
      db.delete(panelPosts).where(oldest(panelPosts.claimedAt, before(PANEL_POST_INTERVAL_MS), limit, sql`${panelPosts.unrecorded} = 0`)),
    ),
  ];
}

/**
 * 保持期間が過ぎたデータを整理し、種類ごとの件数だけをログに残す。
 * クエリごとに完結するため、途中で止まっても、重ねて実行しても問題ない。上限に達したら残りは次回に続ける。
 */
export async function runCleanup(db: Db, now: Date): Promise<void> {
  let remaining = cleanupTasks(db, now);
  const counts = Object.fromEntries(remaining.map(({ name }) => [name, 0]));
  const failed: string[] = [];

  // 1種類の大量のデータがほかの整理を妨げないよう、1クエリずつ順番に進める
  for (let queries = 0; queries < MAX_QUERIES && remaining.length > 0; queries++) {
    const [task, ...others] = remaining as [CleanupTask, ...CleanupTask[]];
    remaining = others;
    try {
      const { meta } = await task.run();
      counts[task.name]! += meta.changes;
      if (meta.changes >= task.batchSize) remaining.push(task);
    } catch (error) {
      failed.push(task.name);
      console.error(`Scheduled cleanup failed: ${task.name}`, describeCause(error));
    }
  }

  console.log(JSON.stringify({ message: "Scheduled cleanup", ...counts, unfinished: remaining.map(({ name }) => name), failed }));
  // Cloudflare の実行履歴にも失敗として残す
  if (failed.length > 0) throw new Error(`Scheduled cleanup failed: ${failed.join(", ")}`);
}
