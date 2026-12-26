import { and, desc, eq, lt } from "drizzle-orm";
import type { Db } from "../db/client";
import { gates, quizSessions, type Gate, type QuizSession } from "../db/schema";
import { QuizNotReadyError, UserFacingError } from "../errors";
import type { GateRule } from "../quiz/rules";
import { arrangeQuestions, drawQuestionIds, type Rng } from "../quiz/sampling";
import { isPassed, scoreAnswers, type PassCriteria } from "../quiz/scoring";
import type { QuestionSnapshot } from "../quiz/types";
import { findCandidates, loadSnapshots } from "./packs";

const DAY_MS = 24 * 60 * 60 * 1000;
const PERFECT_SCORE: PassCriteria = { passType: "all", passThreshold: 100 };

export interface SessionContext {
  db: Db;
  now: () => Date;
  rng: Rng;
}

export interface SessionWithGate {
  session: QuizSession;
  /** カテゴリプレビューでは null */
  gate: Gate | null;
}

interface Participant {
  guildId: string;
  userId: string;
}

/** 直近の不合格からの待機が終わる時刻。待機不要なら null。 */
export function cooldownEndsAt(lastFailedAt: Date | null | undefined, cooldownSeconds: number, now: Date): Date | null {
  if (!lastFailedAt) return null;
  const end = new Date(lastFailedAt.getTime() + cooldownSeconds * 1000);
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

export type StartResult =
  | { kind: "cooldown"; until: Date }
  | { kind: "started" | "resumed"; session: QuizSession };

/**
 * 本番の受験を開始する。受験中のセッションがあれば引き直しを防ぐため再開する
 * （ゲートの設定変更後、または開始から24時間を過ぎたものは破棄する）。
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

  const [[lastFailed], [active]] = await db.batch([
    db
      .select({ finishedAt: quizSessions.finishedAt })
      .from(quizSessions)
      .where(and(mine, eq(quizSessions.status, "failed")))
      .orderBy(desc(quizSessions.finishedAt))
      .limit(1),
    findActive,
  ]);

  const until = cooldownEndsAt(lastFailed?.finishedAt, gate.cooldownSeconds, now);
  if (until) return { kind: "cooldown", until };

  if (active) {
    const usable = active.startedAt >= gate.updatedAt && now.getTime() - active.startedAt.getTime() < DAY_MS;
    if (usable) return { kind: "resumed", session: active };
    await db.delete(quizSessions).where(eq(quizSessions.id, active.id));
  }

  const questions = await drawQuestions(ctx, participant.guildId, gate.rules, gate);
  const [created] = await db
    .insert(quizSessions)
    .values(newSession(participant, questions, now, { gateId: gate.id }))
    .onConflictDoNothing()
    .returning();
  if (created) return { kind: "started", session: created };

  // 同時クリックで先に作られたセッションに合流する
  const [concurrent] = await findActive;
  if (!concurrent) throw new UserFacingError("Could not start the quiz. Please try again.");
  return { kind: "resumed", session: concurrent };
}

async function insertPreview(
  ctx: SessionContext,
  participant: Participant,
  questions: QuestionSnapshot[],
  extra: { gateId?: string; previewLabel?: string },
): Promise<QuizSession> {
  const now = ctx.now();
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
    ctx.db
      .insert(quizSessions)
      .values(newSession(participant, questions, now, { ...extra, isPreview: true }))
      .returning(),
  ]);
  return session!;
}

export async function startGatePreview(ctx: SessionContext, participant: Participant, gate: Gate): Promise<QuizSession> {
  const questions = await drawQuestions(ctx, participant.guildId, gate.rules, gate);
  return insertPreview(ctx, participant, questions, { gateId: gate.id, previewLabel: gate.title });
}

/**
 * ロール取得済のメンバーが遊ぶための受験。本番の記録と分けるためプレビューとして保存し、
 * 管理者のプレビューとは previewLabel がないことで区別する。
 */
export async function startPractice(ctx: SessionContext, participant: Participant, gate: Gate): Promise<QuizSession> {
  const questions = await drawQuestions(ctx, participant.guildId, gate.rules, gate);
  return insertPreview(ctx, participant, questions, { gateId: gate.id });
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

export async function findSession(
  db: Db,
  participant: Participant,
  sessionId: string,
): Promise<SessionWithGate | undefined> {
  const [row] = await db
    .select({ session: quizSessions, gate: gates })
    .from(quizSessions)
    .leftJoin(gates, eq(quizSessions.gateId, gates.id))
    .where(
      and(
        eq(quizSessions.id, sessionId),
        eq(quizSessions.guildId, participant.guildId),
        eq(quizSessions.userId, participant.userId),
      ),
    );
  return row;
}

/**
 * 回答を記録して次へ進める。連打や古いボタンによる回答は無視して現在の状態を返す。
 * `justPassed` は、この呼び出しで本番の受験に合格したときだけ true。
 */
export async function submitAnswer(
  ctx: SessionContext,
  participant: Participant,
  input: { sessionId: string; questionIndex: number; choiceIndexes: number[] },
): Promise<(SessionWithGate & { justPassed: boolean }) | undefined> {
  const found = await findSession(ctx.db, participant, input.sessionId);
  if (!found) return undefined;
  const { session, gate } = found;
  if (session.status !== "in_progress" || session.currentIndex !== input.questionIndex) {
    return { ...found, justPassed: false };
  }

  const question = session.questionsSnapshot[session.currentIndex]!;
  const selected = [...new Set(input.choiceIndexes)].map((i) => question.choices[i]?.id);
  if (selected.length === 0 || selected.includes(undefined) || (question.type === "single" && selected.length !== 1)) {
    throw new UserFacingError("That answer is not valid.");
  }

  const answers = [...session.answers, selected as string[]];
  const currentIndex = session.currentIndex + 1;
  const finished = currentIndex >= session.total;
  const score = scoreAnswers(session.questionsSnapshot, answers);
  const [updated] = await ctx.db
    .update(quizSessions)
    .set({
      answers,
      currentIndex,
      score,
      ...(finished && {
        status: isPassed(score, session.total, gate ?? PERFECT_SCORE) ? ("passed" as const) : ("failed" as const),
        finishedAt: ctx.now(),
      }),
    })
    // 楽観ロック: 同時に届いた回答のうち1つだけを採用する
    .where(
      and(
        eq(quizSessions.id, session.id),
        eq(quizSessions.status, "in_progress"),
        eq(quizSessions.currentIndex, session.currentIndex),
      ),
    )
    .returning();

  if (!updated) {
    const latest = await findSession(ctx.db, participant, input.sessionId);
    return latest && { ...latest, justPassed: false };
  }
  return { session: updated, gate, justPassed: updated.status === "passed" && !updated.isPreview };
}
