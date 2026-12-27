import { and, desc, eq, gt, isNull, lt, lte, ne, not, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/client";
import { gates, quizSessions, type Gate, type QuizSession } from "../db/schema";
import { QuizNotReadyError, UserFacingError } from "../errors";
import type { GateRule } from "../quiz/rules";
import { arrangeQuestions, drawQuestionIds, type Rng } from "../quiz/sampling";
import { isPassed, scoreAnswers, type PassCriteria } from "../quiz/scoring";
import type { QuestionSnapshot } from "../quiz/types";
import { findCandidates, loadSnapshots } from "./packs";
import { isStopped } from "./orphans";
import { ATTEMPT_DAYS, cutoff, DAY_MS, GRANT_DAYS, isGrantExpired, retained } from "./retention";
import {
  allGranted,
  isGranted,
  sameRoleSet,
  targetsOf,
  type RoleProgress,
  type RoleTargets,
} from "./roles";
import { gateUnchanged, settleGateTimeouts, settleTimedOut } from "./timeouts";

const PERFECT_SCORE: PassCriteria = { passType: "all", passThreshold: 100 };

export interface SessionContext {
  db: Db;
  now: () => Date;
  rng: Rng;
  /** 本番の受験を時間切れで終了したときに、その id とともに呼ばれる。不合格時の動作があるゲートのものは含まない */
  onTimedOut?: (sessionIds: string[]) => void;
}

export interface SessionWithGate {
  session: QuizSession;
  /** カテゴリプレビューでは null */
  gate: Gate | null;
  /**
   * 不合格時の動作があるゲートの本番の受験を、この呼び出しで時間切れにしたこと。終了させるのは1回だけのため、
   * 受け取った側が1回だけ動作を行い、その結果とともに合否のログに残す（`onTimedOut` は呼ばれない）
   */
  justTimedOut?: boolean;
}

/**
 * 本番の合格で行えるロールの変更。合格後にゲートのロールの組が変わっていれば、
 * 合格時の組も新しい組も使えないため null。
 */
export const earnedRoles = ({ session, gate }: SessionWithGate): RoleTargets | null =>
  session.status === "passed" && !session.isPreview && gate && sameRoleSet(session, gate)
    ? targetsOf({ ...session, roleId: gate.roleId })
    : null;

/** まだ終わっておらず、期限までにこの合格で行えるロールの変更 */
export const claimableRoles = (target: SessionWithGate, now: Date): RoleTargets | null =>
  target.session.grantStatus === "pending" && !isGrantExpired(target.session, now) ? earnedRoles(target) : null;

export interface Participant {
  guildId: string;
  userId: string;
}

/** 受験に必要なロールを、操作した時点で持っていないか */
export const lacksRequiredRole = (gate: Pick<Gate, "requiredRoleId">, roles: readonly string[]): boolean =>
  gate.requiredRoleId !== null && !roles.includes(gate.requiredRoleId);

const PAUSED = "This quiz is paused, so new attempts can't be started right now. Please try again later.";

/**
 * 受験を続けられる条件（開始から24時間未満かつ制限時間内で、開始後にゲートの設定が変わっていない）。
 * 確認と書き込みの間の変更を見逃さないよう、更新時の WHERE でも使う。
 */
export const isLive = (now: Date): SQL =>
  sql`(${quizSessions.startedAt} > ${now.getTime() - DAY_MS}
    AND (${quizSessions.expiresAt} IS NULL OR ${quizSessions.expiresAt} > ${now.getTime()})
    AND (${quizSessions.gateId} IS NULL OR ${gateUnchanged}))`;

/**
 * 作成した受験を、その間にゲートが停止・変更されていれば取り消す。
 * 作成と同じ batch（1トランザクション）で実行し、古いボタンや同時の操作で受験を始められないようにする。
 */
const discardUnlessOpen = (db: Db, sessionId: string, now: Date) =>
  db.delete(quizSessions).where(
    and(
      eq(quizSessions.id, sessionId),
      not(
        sql`(${isLive(now)} AND EXISTS (SELECT 1 FROM ${gates} WHERE ${gates.id} = ${quizSessions.gateId} AND ${gates.pausedAt} IS NULL AND ${gates.orphanedAt} IS NULL))`,
      ),
    ),
  );

/** 受験を作成できなかった理由を、ゲートの最新の状態から判断する。 */
async function startRejected(db: Db, gateId: string): Promise<UserFacingError> {
  const gate = await db.query.gates.findFirst({ where: eq(gates.id, gateId) });
  return new UserFacingError(gate && isStopped(gate) ? PAUSED : "The quiz was just changed, so it could not be started. Please try again.");
}

/**
 * そのゲートでの直近の不合格。待機はこれだけで決まるため、解除した後に古い不合格の待機が復活することはない。
 * 同時刻の不合格が複数あれば、解除していないものを優先する。保持期間が過ぎた不合格は、整理の前でも使わない。
 */
export const latestFailure = (db: Db, { guildId, userId }: Participant, gateId: string, now: Date) =>
  db
    .select({
      id: quizSessions.id,
      finishedAt: quizSessions.finishedAt,
      cooldownWaivedAt: quizSessions.cooldownWaivedAt,
      endReason: quizSessions.endReason,
    })
    .from(quizSessions)
    .where(
      and(
        eq(quizSessions.guildId, guildId),
        eq(quizSessions.userId, userId),
        eq(quizSessions.gateId, gateId),
        eq(quizSessions.isPreview, false),
        eq(quizSessions.status, "failed"),
        gt(quizSessions.finishedAt, cutoff(now, ATTEMPT_DAYS)),
      ),
    )
    .orderBy(desc(quizSessions.finishedAt), sql`${quizSessions.cooldownWaivedAt} IS NOT NULL`, desc(quizSessions.id))
    .limit(1);

/** 直近の不合格からの待機が終わる時刻。待機不要なら null。 */
export function cooldownEndsAt(
  failure: Pick<QuizSession, "finishedAt" | "cooldownWaivedAt"> | undefined,
  cooldownSeconds: number,
  now: Date,
): Date | null {
  if (!failure?.finishedAt || failure.cooldownWaivedAt) return null;
  const end = new Date(failure.finishedAt.getTime() + cooldownSeconds * 1000);
  return end > now ? end : null;
}

async function drawQuestions(
  { db, rng }: SessionContext,
  guildId: string,
  rules: GateRule[],
  options: { shuffleQuestions: boolean; shuffleChoices: boolean },
): Promise<QuestionSnapshot[]> {
  if (rules.length === 0) throw new QuizNotReadyError("This quiz is not ready yet. No questions have been set up.");
  const ids = drawQuestionIds(await findCandidates(db, guildId, rules), rules, rng);
  const snapshots = await loadSnapshots(db, ids);
  if (snapshots.length !== ids.length) {
    throw new UserFacingError("The quiz was updated, so it could not be started. Please try again.");
  }
  return arrangeQuestions(snapshots, options, rng);
}

const newSession = (
  participant: Participant,
  questions: QuestionSnapshot[],
  now: Date,
  extra: Partial<typeof quizSessions.$inferInsert>,
): typeof quizSessions.$inferInsert => ({
  ...participant,
  id: crypto.randomUUID(),
  questionsSnapshot: questions,
  answers: [],
  total: questions.length,
  startedAt: now,
  ...extra,
});

/** ゲートの問題を出す受験に共通の値。制限時間はここで期限にし、再開しても延ばさない */
const gateValues = (gate: Gate, now: Date) => ({
  gateId: gate.id,
  gateRevision: gate.revision,
  expiresAt: gate.timeLimitSeconds === null ? null : new Date(now.getTime() + gate.timeLimitSeconds * 1000),
});

/**
 * `timedOut` は、待機の原因、または直前まで続いていた受験が時間切れになったこと。
 * `failed` は、続いていた受験をこの呼び出しで時間切れにし、不合格時の動作を行う必要があること
 */
export type StartResult =
  | { kind: "failed"; session: QuizSession }
  | { kind: "cooldown"; until: Date; timedOut: boolean }
  | { kind: "started" | "resumed"; session: QuizSession; timedOut: boolean };

/**
 * 本番の受験を開始する。受験中のセッションがあれば引き直しを防ぐため再開する
 * （ゲートの設定変更後、または開始から24時間を過ぎたものは破棄し、制限時間を過ぎたものは不合格にする）。
 * 停止中のゲートでは、再開だけができる。
 */
export async function startGateSession(ctx: SessionContext, participant: Participant, gate: Gate): Promise<StartResult> {
  const { db } = ctx;
  const now = ctx.now();
  const mine = and(
    eq(quizSessions.guildId, participant.guildId),
    eq(quizSessions.userId, participant.userId),
    eq(quizSessions.gateId, gate.id),
    eq(quizSessions.isPreview, false),
  );
  const findActive = db
    .select()
    .from(quizSessions)
    .where(and(mine, eq(quizSessions.status, "in_progress")))
    .limit(1);

  const [settled, [lastFailed], , [active]] = await db.batch([
    // 時間切れを破棄したり、その待機を見落としたりしないよう、最初に確定する
    settleGateTimeouts(db, gate, now, participant.userId).returning(),
    latestFailure(db, participant, gate.id, now),
    db.delete(quizSessions).where(and(mine, eq(quizSessions.status, "in_progress"), not(isLive(now)))),
    findActive,
  ]);

  const timedOut = settled.length > 0;
  // キックやBANの対象になった人が、そのまま次の受験を始めないようにする
  if (timedOut && gate.failAction !== "none") return { kind: "failed", session: settled[0]! };
  if (timedOut) ctx.onTimedOut?.(settled.map(({ id }) => id));

  if (isStopped(gate) && !active) throw new UserFacingError(PAUSED);

  const until = cooldownEndsAt(lastFailed, gate.cooldownSeconds, now);
  if (until) return { kind: "cooldown", until, timedOut: lastFailed?.endReason === "timed_out" };

  if (active) return { kind: "resumed", session: active, timedOut };

  const questions = await drawQuestions(ctx, participant.guildId, gate.rules, gate);
  const values = newSession(participant, questions, now, gateValues(gate, now));
  const [, , [session]] = await db.batch([
    db.insert(quizSessions).values(values).onConflictDoNothing(),
    discardUnlessOpen(db, values.id, now),
    findActive,
  ]);
  if (!session) throw await startRejected(db, gate.id);
  // 同時クリックで先に作られたセッションがあれば、それに合流している
  return { kind: session.id === values.id ? "started" : "resumed", session, timedOut };
}

async function insertPreview(
  ctx: SessionContext,
  participant: Participant,
  questions: QuestionSnapshot[],
  { gate, previewLabel }: { gate?: Gate; previewLabel?: string },
): Promise<QuizSession> {
  const now = ctx.now();
  const values = newSession(participant, questions, now, { ...(gate && gateValues(gate, now)), previewLabel, isPreview: true });
  const [, [session]] = await ctx.db.batch([
    // プレビューは記録として残す必要がないため、古いものをついでに掃除する
    ctx.db
      .delete(quizSessions)
      .where(
        and(
          eq(quizSessions.guildId, participant.guildId),
          eq(quizSessions.userId, participant.userId),
          eq(quizSessions.isPreview, true),
          lt(quizSessions.startedAt, new Date(now.getTime() - DAY_MS)),
        ),
      ),
    ctx.db.insert(quizSessions).values(values).returning(),
  ]);
  return session!;
}

export async function startGatePreview(ctx: SessionContext, participant: Participant, gate: Gate): Promise<QuizSession> {
  const questions = await drawQuestions(ctx, participant.guildId, gate.rules, gate);
  return insertPreview(ctx, participant, questions, { gate, previewLabel: gate.title });
}

/**
 * ロール取得済のメンバーが遊ぶための受験。本番の記録と分けるためプレビューとして保存し、
 * 管理者のプレビューとは previewLabel がないことで区別する。本番と同じく、停止中は始められない。
 */
export async function startPractice(ctx: SessionContext, participant: Participant, gate: Gate): Promise<QuizSession> {
  if (isStopped(gate)) throw new UserFacingError(PAUSED);
  const questions = await drawQuestions(ctx, participant.guildId, gate.rules, gate);
  const session = await insertPreview(ctx, participant, questions, { gate });
  const discarded = await discardUnlessOpen(ctx.db, session.id, session.startedAt).returning({ id: quizSessions.id });
  if (discarded.length > 0) throw await startRejected(ctx.db, gate.id);
  return session;
}

/** 指定数に満たない場合は、ある分だけ出題する。 */
export async function startCategoryPreview(
  ctx: SessionContext,
  participant: Participant,
  rule: GateRule,
  label: string,
): Promise<QuizSession> {
  const candidates = await findCandidates(ctx.db, participant.guildId, [rule]);
  if (candidates.length === 0) throw new UserFacingError(`No questions are available for ${label}.`);
  const questions = await drawQuestions(
    ctx,
    participant.guildId,
    [{ ...rule, count: Math.min(rule.count, candidates.length) }],
    { shuffleQuestions: true, shuffleChoices: true },
  );
  return insertPreview(ctx, participant, questions, { previewLabel: label });
}

/**
 * 自分の受験を読み込む。制限時間を過ぎていれば、不合格として終了してから返す。
 * それ以外の理由で続けられなくなった受験中のものと、保持期間が過ぎた記録は返さない。
 * 終了から時間が経って期限切れになった問題と回答は、消去済みとして返す。
 */
export async function findSession(
  { db, now: clock, onTimedOut }: Pick<SessionContext, "db" | "now" | "onTimedOut">,
  participant: Participant,
  sessionId: string,
): Promise<SessionWithGate | undefined> {
  const now = clock();
  const mine = and(
    eq(quizSessions.id, sessionId),
    eq(quizSessions.guildId, participant.guildId),
    eq(quizSessions.userId, participant.userId),
  );
  const [row] = await db
    .select({ session: quizSessions, gate: gates, live: sql<number>`${isLive(now)}` })
    .from(quizSessions)
    .leftJoin(gates, eq(quizSessions.gateId, gates.id))
    .where(mine);
  if (!row) return undefined;
  const { session, gate, live } = row;
  const finished = (ended: QuizSession | undefined): SessionWithGate | undefined => {
    const kept = ended && retained(ended, now);
    return kept && { session: kept, gate };
  };
  if (session.status !== "in_progress") return finished(session);
  if (live) return { session, gate };
  if (!session.expiresAt || session.expiresAt > now) return undefined;

  const [settled] = await settleTimedOut(db, now, mine).returning();
  if (settled) {
    const justTimedOut = !settled.isPreview && gate !== null && gate.failAction !== "none";
    if (!settled.isPreview && !justTimedOut) onTimedOut?.([settled.id]);
    const ended = finished(settled);
    return ended && { ...ended, justTimedOut };
  }
  // ほかのリクエストが先に終了していれば、その結果を返す
  const [latest] = await db.select().from(quizSessions).where(and(mine, ne(quizSessions.status, "in_progress")));
  return finished(latest);
}

/**
 * `justFinished` は、この呼び出しで本番の受験の合否が決まったときだけ true。時間切れは `onTimedOut` で知らせるため含まない。
 * `outdated` は、見直し中にほかの画面で回答が変わっていたため、変更や提出をしなかったこと。
 */
export type SessionUpdate = SessionWithGate & { justFinished: boolean; outdated?: boolean };

/** 全問に答え、提出する前に見直しているか */
export const isChecking = (session: Pick<QuizSession, "status" | "currentIndex" | "total">): boolean =>
  session.status === "in_progress" && session.currentIndex >= session.total;

/** 楽観ロック: 同時に届いた操作のうち1つだけを採用し、期限の経過と直前のゲートの変更も検出する */
const unlessChanged = (session: QuizSession, now: Date) =>
  and(
    eq(quizSessions.id, session.id),
    eq(quizSessions.status, "in_progress"),
    eq(quizSessions.currentIndex, session.currentIndex),
    eq(quizSessions.answersRevision, session.answersRevision),
    isLive(now),
  );

/** 書き込めなかったときの、最新の状態 */
async function unchanged(ctx: SessionContext, participant: Participant, sessionId: string): Promise<SessionUpdate | undefined> {
  const latest = await findSession(ctx, participant, sessionId);
  return latest && { ...latest, justFinished: false };
}

type Member = Participant & { roles: readonly string[] };

/**
 * 必要なロールを持っていない間は、管理者のプレビューを除いて回答や提出を受け付けない。
 * 確認の後に必要なロールが変更されても、revision が変わるため書き込み時に検出される。
 */
function assertMayAnswer({ session, gate }: SessionWithGate, { roles }: Member, notDone: string): void {
  if (gate && session.previewLabel === null && lacksRequiredRole(gate, roles)) {
    throw new UserFacingError(
      `You need the <@&${gate.requiredRoleId}> role to take this quiz. ${notDone} Once you have the role, you can continue from here.`,
    );
  }
}

function toChoiceIds(question: QuestionSnapshot, choiceIndexes: number[]): string[] {
  const selected = [...new Set(choiceIndexes)].map((i) => question.choices[i]?.id);
  if (selected.length === 0 || selected.includes(undefined) || (question.type === "single" && selected.length !== 1)) {
    throw new UserFacingError("That answer is not valid.");
  }
  return selected as string[];
}

/**
 * 回答を記録して次へ進める。最後の問題に答えても、提出するまで合否は決めない。
 * 連打や古いボタンによる回答は無視して現在の状態を返す。
 * 続けられなくなった受験への回答は記録せず undefined を返す。
 */
export async function submitAnswer(
  ctx: SessionContext,
  participant: Member,
  input: { sessionId: string; questionIndex: number; choiceIndexes: number[] },
): Promise<SessionUpdate | undefined> {
  const found = await findSession(ctx, participant, input.sessionId);
  if (!found) return undefined;
  const { session, gate } = found;
  if (session.status !== "in_progress" || isChecking(session) || session.currentIndex !== input.questionIndex) {
    return { ...found, justFinished: false };
  }
  assertMayAnswer(found, participant, "Your answer was not counted.");

  const answers = [...session.answers, toChoiceIds(session.questionsSnapshot[session.currentIndex]!, input.choiceIndexes)];
  const [updated] = await ctx.db
    .update(quizSessions)
    .set({ answers, currentIndex: session.currentIndex + 1, score: scoreAnswers(session.questionsSnapshot, answers) })
    .where(unlessChanged(session, ctx.now()))
    .returning();
  if (!updated) return unchanged(ctx, participant, input.sessionId);
  return { session: updated, gate, justFinished: false };
}

/**
 * 見直し中に、答えた問題の回答を1つ変更する。変更の画面を開いた後にほかの回答が変わっていれば、
 * 何もせず現在の状態を返す。連打などで、すでに同じ回答になっていれば成功として扱う。
 */
export async function changeAnswer(
  ctx: SessionContext,
  participant: Member,
  input: { sessionId: string; questionIndex: number; answersRevision: number; choiceIndexes: number[] },
): Promise<SessionUpdate | undefined> {
  const found = await findSession(ctx, participant, input.sessionId);
  if (!found) return undefined;
  const { session, gate } = found;
  if (!isChecking(session)) return { ...found, justFinished: false };
  assertMayAnswer(found, participant, "Your change was not saved.");

  const question = session.questionsSnapshot[input.questionIndex];
  if (!question) throw new UserFacingError("That answer is not valid.");
  const selected = toChoiceIds(question, input.choiceIndexes);
  const isSaved = ({ answers }: QuizSession) => {
    const saved = answers[input.questionIndex] ?? [];
    return saved.length === selected.length && saved.every((id) => selected.includes(id));
  };
  if (isSaved(session)) return { ...found, justFinished: false };
  if (session.answersRevision !== input.answersRevision) return { ...found, justFinished: false, outdated: true };

  const answers = session.answers.with(input.questionIndex, selected);
  const [updated] = await ctx.db
    .update(quizSessions)
    .set({ answers, score: scoreAnswers(session.questionsSnapshot, answers), answersRevision: session.answersRevision + 1 })
    .where(unlessChanged(session, ctx.now()))
    .returning();
  if (updated) return { session: updated, gate, justFinished: false };
  const latest = await unchanged(ctx, participant, input.sessionId);
  return latest && { ...latest, outdated: isChecking(latest.session) && !isSaved(latest.session) };
}

/**
 * 見直した回答を提出し、合否を決める。提出の画面を出した後に回答が変わっていれば、
 * 何もせず現在の状態を返す。連打しても、合否が決まるのは1回だけ。
 */
export async function submitQuiz(
  ctx: SessionContext,
  participant: Member,
  input: { sessionId: string; answersRevision: number },
): Promise<SessionUpdate | undefined> {
  const found = await findSession(ctx, participant, input.sessionId);
  if (!found) return undefined;
  const { session, gate } = found;
  if (!isChecking(session)) return { ...found, justFinished: false };
  assertMayAnswer(found, participant, "Your answers were not submitted.");
  if (session.answersRevision !== input.answersRevision) return { ...found, justFinished: false, outdated: true };

  const score = scoreAnswers(session.questionsSnapshot, session.answers);
  const passed = isPassed(score, session.total, gate ?? PERFECT_SCORE);
  const earnsRole = passed && !session.isPreview && gate !== null;
  const now = ctx.now();
  const [updated] = await ctx.db
    .update(quizSessions)
    .set({
      score,
      status: passed ? "passed" : "failed",
      finishedAt: now,
      // 後からゲートのロールの組が変わったことを検出するため、合格時の組を残す
      ...(earnsRole && {
        roleId: gate.roleId,
        extraRoleIds: gate.extraRoleIds,
        removeRoleIds: gate.removeRoleIds,
        rolesRevision: gate.rolesRevision,
      }),
      // 付与の途中で処理が止まっても開始パネルから再試行できるよう、合格と同時に残す
      grantStatus: earnsRole ? "pending" : null,
    })
    .where(unlessChanged(session, now))
    .returning();
  if (updated) return { session: updated, gate, justFinished: !updated.isPreview };
  const latest = await unchanged(ctx, participant, input.sessionId);
  return latest && { ...latest, outdated: isChecking(latest.session) };
}

/**
 * 受験を途中でやめ、不合格として終了する。確認の画面を出した後に回答が進むか変わっていれば、
 * 何もせず現在の状態を返す。回答ではないため、必要なロールを失った人もやめられる。
 */
export async function giveUp(
  ctx: SessionContext,
  participant: Participant,
  { sessionId, questionIndex, answersRevision = 0 }: { sessionId: string; questionIndex: number; answersRevision?: number },
): Promise<SessionUpdate | undefined> {
  const found = await findSession(ctx, participant, sessionId);
  if (!found) return undefined;
  const { session, gate } = found;
  if (session.status !== "in_progress" || session.currentIndex !== questionIndex) return { ...found, justFinished: false };
  if (session.answersRevision !== answersRevision) return { ...found, justFinished: false, outdated: true };
  const now = ctx.now();
  const [updated] = await ctx.db
    .update(quizSessions)
    .set({ status: "failed", endReason: "gave_up", finishedAt: now })
    .where(unlessChanged(session, now))
    .returning();
  if (!updated) return unchanged(ctx, participant, sessionId);
  return { session: updated, gate, justFinished: !updated.isPreview };
}

// ---- ロールの付与状態 ------------------------------------------------------

/** 付与の処理が途中で止まったとみなすまでの時間。1回の付与にかかる最大時間より長くする */
const GRANT_CLAIM_MS = 60_000;

/** ほかのリクエストが付与の処理をしている最中か */
export const isGrantInProgress = (session: QuizSession, now: Date): boolean =>
  session.grantStatus === "pending" &&
  session.grantClaimedAt !== null &&
  session.grantClaimedAt.getTime() > now.getTime() - GRANT_CLAIM_MS;

/** 付与と解除を続けられる期限を過ぎていない合格 */
const inGrantWindow = (now: Date) => gt(quizSessions.finishedAt, cutoff(now, GRANT_DAYS));

/** ゲートの現在のロールの組で、付与か解除が終わっておらず、期限も過ぎていない合格を探す。 */
export async function findPendingPass(db: Db, participant: Participant, gate: Gate, now: Date): Promise<QuizSession | undefined> {
  const [session] = await db
    .select()
    .from(quizSessions)
    .where(
      and(
        eq(quizSessions.guildId, participant.guildId),
        eq(quizSessions.userId, participant.userId),
        eq(quizSessions.gateId, gate.id),
        eq(quizSessions.status, "passed"),
        eq(quizSessions.isPreview, false),
        eq(quizSessions.grantStatus, "pending"),
        eq(quizSessions.roleId, gate.roleId),
        eq(quizSessions.rolesRevision, gate.rolesRevision),
        inGrantWindow(now),
      ),
    )
    .orderBy(desc(quizSessions.finishedAt))
    .limit(1);
  return session;
}

/**
 * 受験に必要なロールを持っていないため、この合格の処理を続けられないか。
 * 付与がすべて済んでいて、必要なロール自体を外すゲートなら、外した後も残りの解除を続けられる。
 */
export const lacksRoleToFinish = ({ session, gate }: SessionWithGate, roles: readonly string[]): boolean =>
  gate !== null &&
  lacksRequiredRole(gate, roles) &&
  !(session.removeRoleIds.includes(gate.requiredRoleId!) && allGranted(targetsOf({ ...session, roleId: gate.roleId }), session.roleProgress));

/** 合格の処理を続けてよいか（ゲートのロールの組と、受験に必要なロールの確認）。lacksRoleToFinish と同じ条件を、書き込み時にも使う */
const mayFinish = (roles: readonly string[]): SQL =>
  sql`EXISTS (SELECT 1 FROM ${gates}
    WHERE ${gates.id} = ${quizSessions.gateId}
      AND ${gates.roleId} = ${quizSessions.roleId}
      AND ${gates.rolesRevision} = ${quizSessions.rolesRevision}
      AND (${gates.requiredRoleId} IS NULL
        OR ${gates.requiredRoleId} IN (SELECT value FROM json_each(${JSON.stringify(roles)}))
        OR (${gates.requiredRoleId} IN (SELECT value FROM json_each(${quizSessions.removeRoleIds}))
          AND (SELECT count(*) FROM json_each(${quizSessions.roleProgress}) WHERE value IN ('granted', 'held'))
            = json_array_length(${quizSessions.extraRoleIds}) + 1)))`;

const mergeProgress = (progress: RoleProgress) => sql`json_patch(${quizSessions.roleProgress}, ${JSON.stringify(progress)})`;

/**
 * 処理が終わっていない合格の付与対象のうち、本人がすでに持っているロールを、付与済みとして記録する。
 * 付与の成功を記録できていなかった場合や手動で付与された場合も、後の剥奪をこの合格で取り消せないようにする。
 */
export async function noteHeldRoles<T extends SessionWithGate>(db: Db, target: T, roles: readonly string[], now: Date): Promise<T> {
  const { session } = target;
  const held = (claimableRoles(target, now)?.grant ?? []).filter((id) => roles.includes(id) && !isGranted(session.roleProgress[id]));
  if (held.length === 0) return target;
  const progress: RoleProgress = Object.fromEntries(held.map((id) => [id, "held"]));
  await db
    .update(quizSessions)
    .set({ roleProgress: mergeProgress(progress) })
    .where(and(eq(quizSessions.id, session.id), eq(quizSessions.grantStatus, "pending")));
  return { ...target, session: { ...session, roleProgress: { ...session.roleProgress, ...progress } } };
}

/**
 * 付与の処理を始める権利を得る。処理済み、合格からの期限切れ、ほかのリクエストが処理中、ゲートのロールの組が変わった、
 * または操作した人が受験に必要なロール（ゲートの現在の設定）を持っていなければ undefined。
 * 遅れて届いた付与が、その間に手動で剥奪されたロールを戻してしまうのを防ぐ。
 */
export async function claimGrant(
  db: Db,
  sessionId: string,
  roles: readonly string[],
  now: Date,
): Promise<QuizSession | undefined> {
  const [claimed] = await db
    .update(quizSessions)
    .set({ grantClaimedAt: now })
    .where(
      and(
        eq(quizSessions.id, sessionId),
        eq(quizSessions.status, "passed"),
        eq(quizSessions.isPreview, false),
        eq(quizSessions.grantStatus, "pending"),
        or(isNull(quizSessions.grantClaimedAt), lte(quizSessions.grantClaimedAt, new Date(now.getTime() - GRANT_CLAIM_MS))),
        inGrantWindow(now),
        mayFinish(roles),
      ),
    )
    .returning();
  return claimed;
}

const stillClaimed = (claimed: QuizSession) =>
  and(
    eq(quizSessions.id, claimed.id),
    eq(quizSessions.grantStatus, "pending"),
    eq(quizSessions.grantClaimedAt, claimed.grantClaimedAt!),
  );

/**
 * ここまでの結果を残し、次の変更を続けてよければ true。処理の途中で、ゲートの削除、ロールの組や
 * 必要なロールの変更があったか、合格からの期限が過ぎたか、ほかのリクエストが処理を終えていれば false。
 */
export async function saveProgress(
  db: Db,
  claimed: QuizSession,
  progress: RoleProgress,
  roles: readonly string[],
  now: Date,
): Promise<boolean> {
  const [, current] = await db.batch([
    db.update(quizSessions).set({ roleProgress: mergeProgress(progress) }).where(stillClaimed(claimed)),
    db.select({ id: quizSessions.id }).from(quizSessions).where(and(stillClaimed(claimed), inGrantWindow(now), mayFinish(roles))),
  ]);
  return current.length > 0;
}

/** 終わらなかったときに、ここまでの結果を残して、すぐ再試行できるようにする。 */
export async function releaseGrant(db: Db, claimed: QuizSession, progress: RoleProgress): Promise<void> {
  await db
    .update(quizSessions)
    .set({ grantClaimedAt: null, roleProgress: mergeProgress(progress) })
    .where(stillClaimed(claimed));
}

/** 付与の失敗を合否のログに初めて投稿するなら、記録して true。この合格について投稿済みなら false。 */
export async function claimGrantFailureLog(db: Db, sessionId: string, now: Date): Promise<boolean> {
  const claimed = await db
    .update(quizSessions)
    .set({ grantFailureLoggedAt: now })
    .where(and(eq(quizSessions.id, sessionId), isNull(quizSessions.grantFailureLoggedAt)))
    .returning({ id: quizSessions.id });
  return claimed.length > 0;
}

/** 投稿できなかった付与の失敗を、次に失敗したときに投稿できるようにする。 */
export async function releaseGrantFailureLog(db: Db, sessionId: string): Promise<void> {
  await db.update(quizSessions).set({ grantFailureLoggedAt: null }).where(eq(quizSessions.id, sessionId));
}

/**
 * `roles` は、本人が受け取った組。その後に変わった組での合格は、まだ使えるため対象にしない。
 * 期限切れの合格はもう使えず、付与済みとして履歴に残すと誤りになるため、`finishedId`（処理を終えた合格）を除いて変えない。
 */
const settlePasses = (
  db: Db,
  participant: Participant,
  gateId: string,
  roles: { roleId: string | null; rolesRevision: number },
  now: Date,
  finishedId?: string,
) =>
  db
    .update(quizSessions)
    .set({
      grantStatus: sql`CASE WHEN ${quizSessions.roleId} = ${roles.roleId} AND ${quizSessions.rolesRevision} = ${roles.rolesRevision} THEN 'granted' END`,
      grantClaimedAt: null,
    })
    .where(
      and(
        eq(quizSessions.guildId, participant.guildId),
        eq(quizSessions.userId, participant.userId),
        eq(quizSessions.gateId, gateId),
        eq(quizSessions.grantStatus, "pending"),
        lte(quizSessions.rolesRevision, roles.rolesRevision),
        or(inGrantWindow(now), finishedId === undefined ? undefined : eq(quizSessions.id, finishedId)),
      ),
    );

/**
 * ゲートのロールをすべて受け取っていることを記録する。手動で剥奪された後に古い合格で取り戻せないよう、
 * 同じゲートで処理が終わっていない合格をすべて使えなくする。
 */
export async function settleGrants(db: Db, participant: Participant, gate: Gate, now: Date): Promise<void> {
  await settlePasses(db, participant, gate.id, gate, now);
}

/** 合格の処理が終わったことを、ロールごとの結果とともに記録する。ほかの合格の扱いは settleGrants と同じ。 */
export async function finishGrant(db: Db, claimed: QuizSession, progress: RoleProgress, now: Date): Promise<void> {
  await db.batch([
    db.update(quizSessions).set({ roleProgress: mergeProgress(progress) }).where(eq(quizSessions.id, claimed.id)),
    settlePasses(db, claimed, claimed.gateId!, claimed, now, claimed.id),
  ]);
}
