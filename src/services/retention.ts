import type { QuizSession } from "../db/schema";

/*
 * 終了した本番の受験の保持期間。定期整理が遅れていても期限を守るため、読み書きのたびに同じ条件で確認する。
 * どの期間も終了（時間切れなら期限の時刻）から数え、ちょうど過ぎた時点で期限切れとする。変えるときは README も直す。
 */

export const DAY_MS = 24 * 60 * 60 * 1000;

/** 記録全体（得点、合否、ロールの状況、待機の解除）を残す日数。統計と個人の履歴の集計期間でもある */
export const ATTEMPT_DAYS = 90;
/** 問題と回答を残す日数 */
export const DETAILS_DAYS = 7;
/** 合格してから、終わっていないロールの付与と解除を続けられる日数 */
export const GRANT_DAYS = 7;

/** `days` 日の期限を迎えたものの、最も新しい終了時刻。これより後に終了したものだけが期間内 */
export const cutoff = (now: Date, days: number): Date => new Date(now.getTime() - days * DAY_MS);

type Finished = Pick<QuizSession, "finishedAt">;

/** この合格でロールの付与と解除を続けられる期限 */
export const grantDeadline = ({ finishedAt }: Finished): Date => new Date((finishedAt?.getTime() ?? 0) + GRANT_DAYS * DAY_MS);

export const isGrantExpired = (session: Finished, now: Date): boolean => grantDeadline(session) <= now;

/** 期限を過ぎた問題と回答を、消去済みと同じ形にする */
export const withoutExpiredDetails = (session: QuizSession, now: Date): QuizSession =>
  !session.isPreview && !session.detailsClearedAt && session.finishedAt && session.finishedAt <= cutoff(now, DETAILS_DAYS)
    ? { ...session, questionsSnapshot: [], answers: [], detailsClearedAt: now }
    : session;

/** 終了した受験のうち、今見せてよい部分。記録ごと期限が過ぎていれば undefined。プレビューと受験中のものは変えない */
export const retained = (session: QuizSession, now: Date): QuizSession | undefined =>
  !session.isPreview && session.finishedAt && session.finishedAt <= cutoff(now, ATTEMPT_DAYS)
    ? undefined
    : withoutExpiredDetails(session, now);
