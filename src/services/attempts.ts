import { and, count, countDistinct, desc, eq, gt, isNull, max, min, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { gates, quizSessions, type Gate, type QuizSession } from "../db/schema";
import { ATTEMPT_DAYS, cutoff } from "./retention";
import { cooldownEndsAt, isLive, latestFailure, type Participant } from "./sessions";

export const ATTEMPTS_PER_PAGE = 10;

/**
 * 統計と履歴の対象になる、保持期間内に終了した本番の受験。まだ整理されていない古いものは含めない。
 * 部分インデックスを使えるよう、終了時刻のほかは値をパラメータにしない
 */
const isCompleted = (now: Date) =>
  and(sql`${quizSessions.isPreview} = 0 AND ${quizSessions.status} <> 'in_progress'`, gt(quizSessions.finishedAt, cutoff(now, ATTEMPT_DAYS)));

const attemptsOf = ({ guildId, userId }: Participant, gateId: string) =>
  and(eq(quizSessions.guildId, guildId), eq(quizSessions.userId, userId), eq(quizSessions.gateId, gateId));

/** 問題数の違う受験を比べられるよう、得点を正答率（%）にする */
const percentage = sql`${quizSessions.score} * 100.0 / NULLIF(${quizSessions.total}, 0)`;
const passes = sql<number>`COUNT(CASE WHEN ${quizSessions.status} = 'passed' THEN 1 END)`;

export interface GateStats {
  members: number;
  passedMembers: number;
  attempts: number;
  passes: number;
  /** 受験ごとの正答率（%）の平均。受験がなければ null */
  averageScore: number | null;
  firstFinishedAt: Date | null;
  lastFinishedAt: Date | null;
}

export async function getGateStats(db: Db, gate: Pick<Gate, "guildId" | "id">, now: Date): Promise<GateStats> {
  const [stats] = await db
    .select({
      members: countDistinct(quizSessions.userId),
      passedMembers: sql<number>`COUNT(DISTINCT CASE WHEN ${quizSessions.status} = 'passed' THEN ${quizSessions.userId} END)`,
      attempts: count(),
      passes,
      averageScore: sql<number | null>`AVG(${percentage})`,
      firstFinishedAt: min(quizSessions.finishedAt),
      lastFinishedAt: max(quizSessions.finishedAt),
    })
    .from(quizSessions)
    .where(and(eq(quizSessions.guildId, gate.guildId), eq(quizSessions.gateId, gate.id), isCompleted(now)));
  return stats!;
}

/** 問題と回答は、管理者にも見せないため読み込まない */
const attemptColumns = {
  id: quizSessions.id,
  status: quizSessions.status,
  endReason: quizSessions.endReason,
  score: quizSessions.score,
  total: quizSessions.total,
  finishedAt: quizSessions.finishedAt,
  roleId: quizSessions.roleId,
  extraRoleIds: quizSessions.extraRoleIds,
  removeRoleIds: quizSessions.removeRoleIds,
  rolesRevision: quizSessions.rolesRevision,
  roleProgress: quizSessions.roleProgress,
  grantStatus: quizSessions.grantStatus,
  cooldownWaivedAt: quizSessions.cooldownWaivedAt,
};
export type Attempt = Pick<QuizSession, keyof typeof attemptColumns>;

export interface MemberAttempts {
  userId: string;
  attempts: number;
  passes: number;
  /** 正答率（%）の最高。受験がなければ null */
  bestScore: number | null;
  active: Pick<QuizSession, "currentIndex" | "total" | "startedAt" | "expiresAt"> | null;
  /** 待機の原因になっている不合格と、待機が終わる時刻。待機中でなければ null */
  cooldown: { sessionId: string; until: Date } | null;
  /** 新しい順 */
  history: Attempt[];
  page: number;
  pages: number;
}

export async function getMemberAttempts(
  db: Db,
  gate: Gate,
  userId: string,
  requestedPage: number,
  now: Date,
): Promise<MemberAttempts> {
  const participant = { guildId: gate.guildId, userId };
  const mine = attemptsOf(participant, gate.id);
  const [[summary], [failure], [active]] = await db.batch([
    db
      .select({ attempts: count(), passes, bestScore: sql<number | null>`MAX(${percentage})` })
      .from(quizSessions)
      .where(and(mine, isCompleted(now))),
    latestFailure(db, participant, gate.id, now),
    db
      .select({
        currentIndex: quizSessions.currentIndex,
        total: quizSessions.total,
        startedAt: quizSessions.startedAt,
        expiresAt: quizSessions.expiresAt,
      })
      .from(quizSessions)
      .where(and(mine, eq(quizSessions.isPreview, false), eq(quizSessions.status, "in_progress"), isLive(now)))
      .limit(1),
  ]);
  const pages = Math.max(1, Math.ceil(summary!.attempts / ATTEMPTS_PER_PAGE));
  const page = Math.min(Math.max(Math.trunc(requestedPage) || 0, 0), pages - 1);
  const history = await db
    .select(attemptColumns)
    .from(quizSessions)
    .where(and(mine, isCompleted(now)))
    .orderBy(desc(quizSessions.finishedAt), desc(quizSessions.id))
    .limit(ATTEMPTS_PER_PAGE)
    .offset(page * ATTEMPTS_PER_PAGE);
  const until = cooldownEndsAt(failure, gate.cooldownSeconds, now);
  return {
    ...summary!,
    userId,
    active: active ?? null,
    cooldown: until && { sessionId: failure!.id, until },
    history,
    page,
    pages,
  };
}

/** このゲートの本番の受験をした人。ほかのゲートやサーバーの受験、プレビュー、保持期間が過ぎた受験なら undefined。 */
export async function findAttemptOwner(
  db: Db,
  gate: Pick<Gate, "guildId" | "id">,
  sessionId: string,
  now: Date,
): Promise<string | undefined> {
  const [attempt] = await db
    .select({ userId: quizSessions.userId })
    .from(quizSessions)
    .where(
      and(
        eq(quizSessions.id, sessionId),
        eq(quizSessions.guildId, gate.guildId),
        eq(quizSessions.gateId, gate.id),
        isCompleted(now),
      ),
    );
  return attempt?.userId;
}

/**
 * 不合格 `sessionId` による待機を解除し、解除したら true。待機が終わった、解除済み、より新しい不合格がある、
 * または `gate` を読み込んだ後に設定（権限を確認したロールを含む）が変わっていれば、何もせず false。
 */
export async function waiveCooldown(
  db: Db,
  gate: Gate,
  { userId, sessionId }: { userId: string; sessionId: string },
  now: Date,
): Promise<boolean> {
  const participant = { guildId: gate.guildId, userId };
  const latest = db.select({ id: sql`id` }).from(latestFailure(db, participant, gate.id, now).as("latest"));
  const waived = await db
    .update(quizSessions)
    .set({ cooldownWaivedAt: now })
    .where(
      and(
        attemptsOf(participant, gate.id),
        eq(quizSessions.id, sessionId),
        eq(quizSessions.id, latest),
        isNull(quizSessions.cooldownWaivedAt),
        gt(quizSessions.finishedAt, new Date(now.getTime() - gate.cooldownSeconds * 1000)),
        sql`EXISTS (SELECT 1 FROM ${gates} WHERE ${gates.id} = ${gate.id} AND ${gates.revision} = ${gate.revision})`,
      ),
    )
    .returning({ id: quizSessions.id });
  return waived.length > 0;
}
