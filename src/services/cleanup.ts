import { and, asc, lte, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { Db } from "../db/client";
import { alertMentions, packConfirmations, panelPosts, quizSessions } from "../db/schema";
import { describeCause } from "../report";
import { PANEL_POST_INTERVAL_MS } from "./gates";
import { CONFIRMATION_TTL_MS } from "./pack-changes";
import { DAY_MS } from "./sessions";
import { MENTION_INTERVAL_MS } from "./settings";
import { gateUnchanged, settleTimedOut } from "./timeouts";

/** 終了した本番の受験の、問題と回答を残す期間。変えるときは、利用者への案内（messages.ts）と README も直す */
const DETAILS_RETENTION_MS = 30 * DAY_MS;

/** 1回の実行で使うクエリ数の上限。続けて行う時間切れのログの投稿と合わせて、Workers の無料プランの上限（50）に収める */
const MAX_QUERIES = 40;

interface CleanupTask {
  name: string;
  /** 1回のクエリで処理する件数 */
  batchSize: number;
  /** 古いものから batchSize 件までを処理する */
  run: () => Promise<D1Result>;
}

/** `time` が `cutoff` 以前の行を、古い順に `limit` 件まで選ぶ条件 */
const oldest = (time: SQLiteColumn, cutoff: Date, limit: number, filter?: SQL): SQL =>
  sql`rowid IN (SELECT rowid FROM ${time.table} WHERE ${and(filter, lte(time, cutoff))} ORDER BY ${asc(time)} LIMIT ${limit})`;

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
  const withDetails = sql`${quizSessions.isPreview} = 0 AND ${quizSessions.status} <> 'in_progress' AND ${quizSessions.detailsClearedAt} IS NULL`;

  return [
    // 期限の後に操作がなかった本番の受験。不合格として残すため、削除より先に終了する
    task("timedOutAttempts", 100, async (limit) => settleTimedOut(db, now, oldest(quizSessions.expiresAt, now, limit, timed))),
    // 続けられなくなった受験と、プレビュー・for fun。時間切れで終了するのを待っているものは除く
    task("expiredSessions", 100, async (limit) =>
      db.delete(quizSessions).where(oldest(quizSessions.startedAt, before(DAY_MS), limit, and(temporary, sql`NOT (${quizSessions.expiresAt} IS NOT NULL AND ${timed})`))),
    ),
    // 統計・履歴・待機・ロールの付与に使う列は残す
    task("clearedDetails", 100, async (limit) =>
      db
        .update(quizSessions)
        .set({ questionsSnapshot: [], answers: [], detailsClearedAt: now })
        .where(oldest(quizSessions.finishedAt, before(DETAILS_RETENTION_MS), limit, withDetails)),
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
      db.delete(panelPosts).where(oldest(panelPosts.claimedAt, before(PANEL_POST_INTERVAL_MS), limit)),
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
