import type { ActivityLog } from "../activity";
import type { Db } from "../db/client";
import type { Fetch } from "../discord/rest";
import type { Env } from "../env";
import type { Rng } from "../quiz/sampling";
import type { Report } from "../report";

export interface HandlerContext {
  env: Env;
  db: Db;
  fetch: Fetch;
  now: () => Date;
  rng: Rng;
  /** 再試行までの待機 */
  sleep: (ms: number) => Promise<void>;
  waitUntil: (task: Promise<unknown>) => void;
  report: Report;
  activity: ActivityLog;
  /** 本番の受験を時間切れで終了したときに呼ばれる */
  onTimedOut: (sessionIds: string[]) => void;
}
