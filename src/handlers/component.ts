import {
  ComponentType,
  type APIInteractionResponse,
  type APIInteractionResponseCallbackData,
  type APIMessageComponentInteraction,
} from "discord-api-types/v10";
import {
  editMessage,
  ephemeralReply,
  failureNotice,
  formatRoles,
  giveUpMessage,
  SESSION_GONE,
  sessionMessage,
  truncate,
  updateMessage,
  type ViewOptions,
} from "../discord/messages";
import { QuizNotReadyError, UserFacingError, UNKNOWN_ACTION } from "../errors";
import type { Gate } from "../db/schema";
import { findGateById } from "../services/gates";
import { listCategoriesOf } from "../services/packs";
import { isGrantExpired } from "../services/retention";
import { needsRoleChanges, targetsOf } from "../services/roles";
import {
  changeAnswer,
  claimableRoles,
  earnedRoles,
  findPendingPass,
  findSession,
  giveUp,
  lacksRequiredRole,
  noteHeldRoles,
  settleGrants,
  startGateSession,
  startPractice,
  submitAnswer,
  submitQuiz,
  type SessionUpdate,
  type SessionWithGate,
} from "../services/sessions";
import type { HandlerContext } from "./context";
import { defer } from "./defer";
import { deliverRoles, explainPending } from "./delivery";
import { finishFailed } from "./fail-action";
import { refreshClickedPanel, reviveGate } from "./panels";
import { assertCanAccessQuestions, assertCanManageGate, assertManager } from "./permissions";

interface Member {
  guildId: string;
  userId: string;
  roles: string[];
  permissions: bigint;
}

const sessionGone = () => updateMessage({ content: SESSION_GONE });

const CANNOT_START = "This quiz can't be started right now. Please let a server admin know.";

/** 出題の準備不足は、受験者には詳細を伏せて管理者への連絡を促し、スタッフに報告する。 */
async function startOrExplain<T>(ctx: HandlerContext, gate: Gate, start: Promise<T>): Promise<T> {
  try {
    return await start;
  } catch (error) {
    if (!(error instanceof QuizNotReadyError)) throw error;
    ctx.report({
      title: truncate(`Quiz cannot be started: ${gate.title}`, 200),
      cause: error.message,
      critical: {
        key: `questions:${gate.id}`,
        action: "Nobody can take this quiz. Revise **Questions** of the gate, or add questions with **Upload quiz pack**.",
      },
    });
    throw new UserFacingError(CANNOT_START);
  }
}

function assertHasRequiredRole(gate: Gate, member: Member): void {
  if (lacksRequiredRole(gate, member.roles)) {
    throw new UserFacingError(`You need the <@&${gate.requiredRoleId}> role to take this quiz.`);
  }
}

async function handleStart(
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
  member: Member,
  gateId: string,
): Promise<APIInteractionResponse> {
  const found = await findGateById(ctx.db, member.guildId, gateId);
  const gate = found && (await reviveGate(ctx, interaction.message, found));
  ctx.waitUntil(
    refreshClickedPanel(ctx, interaction.message, member.guildId, gateId, gate).catch((error) =>
      ctx.report({ title: "Start panel update failed", cause: error }),
    ),
  );
  if (!gate) throw new UserFacingError("This quiz no longer exists. Please let a server admin know.");
  const participant = { guildId: member.guildId, userId: member.userId };
  const passed = await findPendingPass(ctx.db, participant, gate, ctx.now());
  const targets = targetsOf(gate);
  const owned = formatRoles(targets.grant);
  if (!needsRoleChanges(targets, passed?.roleProgress ?? {}, member.roles)) {
    // 付与の成功を記録できていなかった場合や手動で付与された場合も、後の剥奪を合格で取り消せないようにする
    await settleGrants(ctx.db, participant, gate, ctx.now());
    const done = `You already have ${owned}, so you don't need to take this quiz again.`;
    // 合格後に必要なロールを外すゲートでは、持っていないのが正しい状態のため、取り直すよう案内しない
    if (lacksRequiredRole(gate, member.roles) && targets.remove.includes(gate.requiredRoleId!)) return ephemeralReply(done);
    assertHasRequiredRole(gate, member);
    const session = await startOrExplain(ctx, gate, startPractice(ctx, participant, gate));
    return ephemeralReply({ content: `${done} You can still play it for fun.`, ...sessionMessage({ session, gate }) });
  }

  if (passed) {
    return defer(ctx, interaction, "reply", async () => {
      const message = await deliverRoles(ctx, member, { session: passed, gate });
      // 処理中に期限が過ぎると、再受験を案内することがある
      if (isGrantExpired(passed, ctx.now())) return message;
      return { content: "You already passed this quiz, so you don't need to take it again.", ...message };
    });
  }

  assertHasRequiredRole(gate, member);
  const result = await startOrExplain(ctx, gate, startGateSession(ctx, participant, gate));
  if (result.kind === "failed") {
    return defer(ctx, interaction, "reply", () => finishFailed(ctx, member, { session: result.session, gate }));
  }
  if (result.kind === "cooldown") {
    const reason = result.timedOut ? "⌛ Your last attempt ran out of time, so it counted as not passed.\n" : "";
    return ephemeralReply(`${reason}⏳ You can try this quiz again <t:${Math.ceil(result.until.getTime() / 1000)}:R>.`);
  }
  const resumed = result.kind === "resumed" && result.session.currentIndex > 0;
  // 待機がないか終わっていると、時間切れになった受験の代わりに新しい受験が始まる
  const content = result.timedOut
    ? "⌛ Your last attempt ran out of time, so it counted as not passed. This is a new attempt."
    : resumed
      ? "Picking up where you left off."
      : targets.grant.every((id) => member.roles.includes(id))
        ? `You already have ${owned}. If you pass this quiz, ${formatRoles(targets.remove.filter((id) => member.roles.includes(id)))} will be removed.`
        : undefined;
  // パネルの表示が古いことがあるため、答え始める前にも、不合格時の動作を知らせる
  const notices = [content, failureNotice(gate)].filter(Boolean).join("\n");
  return ephemeralReply({
    ...(notices && { content: notices }),
    ...sessionMessage({ session: result.session, gate }),
  });
}

/**
 * 管理者のプレビューを操作し、`load` が返す状態を表示する。始めた後に権限を失った人が、
 * 残っている画面から続けたり正解を見たりできないよう、操作のたびに `load` より先に確認する。
 */
function handlePreview<T extends SessionWithGate>(
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
  member: Member,
  { session, gate }: SessionWithGate,
  load: () => Promise<T | undefined>,
  render: (latest: T) => APIInteractionResponseCallbackData = (latest) => sessionMessage(latest),
): APIInteractionResponse {
  assertManager(member.permissions);
  return defer(ctx, interaction, "update", async () => {
    // 開始後にパックが変わり、このゲートでは出題されなくなった問題もあるため、ゲート自体も確認する
    if (gate) await assertCanManageGate(ctx, member, gate);
    const ids = session.questionsSnapshot.map((question) => question.questionId);
    await assertCanAccessQuestions(ctx, member, await listCategoriesOf(ctx.db, ids));
    const latest = await load();
    return latest ? render(latest) : { content: SESSION_GONE };
  });
}

/** 付与は行わず、セッションの現在の状態を表示する。この操作で時間切れになった受験なら、不合格時の動作を行う。 */
async function renderCurrent(
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
  member: Member,
  { session, gate, justTimedOut }: SessionWithGate,
  view: ViewOptions = {},
): Promise<APIInteractionResponse> {
  if (justTimedOut) return defer(ctx, interaction, "update", () => finishFailed(ctx, member, { session, gate }, view));
  if (session.previewLabel !== null) {
    const target = { session, gate };
    return handlePreview(ctx, interaction, member, target, async () => target, (latest) => sessionMessage(latest, view));
  }
  const current = { session, gate };
  const earned = earnedRoles(current);
  // 期限が過ぎていても、残りの解除があれば、すべて済んだようには見せない
  const unfinished = session.grantStatus === "pending" && earned !== null && needsRoleChanges(earned, session.roleProgress, member.roles);
  if (earned?.grant.every((id) => member.roles.includes(id)) && !unfinished) {
    if (claimableRoles(current, ctx.now())) await settleGrants(ctx.db, member, gate!, ctx.now());
    return updateMessage(sessionMessage({ session: { ...session, grantStatus: "granted" }, gate }, view));
  }
  const target = await noteHeldRoles(ctx.db, current, member.roles, ctx.now());
  const grantError = explainPending(ctx, member, target);
  return updateMessage(sessionMessage(target, { ...view, grantError, roleMissing: earned !== null, now: ctx.now() }));
}

/** 受験を進めるか終える `act` を行い、その後の状態を表示する。`question` は、提出前の画面で続けて表示する問題 */
async function advance(
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
  member: Member,
  sessionId: string,
  act: () => Promise<SessionUpdate | undefined>,
  question?: number,
): Promise<APIInteractionResponse> {
  const viewOf = ({ outdated }: SessionUpdate): ViewOptions => ({ question, outdated });
  const target = await findSession(ctx, member, sessionId);
  if (!target) return sessionGone();
  if (target.session.previewLabel !== null) {
    return handlePreview(ctx, interaction, member, target, act, (latest) => sessionMessage(latest, viewOf(latest)));
  }
  // もう一度読み込むと、この操作で時間切れになったことが分からなくなる
  if (target.justTimedOut) return renderCurrent(ctx, interaction, member, target);
  const result = await act();
  if (!result) return sessionGone();
  if (result.justFinished) {
    if (result.session.status === "passed") {
      return defer(ctx, interaction, "update", () => deliverRoles(ctx, member, result, true));
    }
    if (result.gate && result.gate.failAction !== "none") {
      return defer(ctx, interaction, "update", () => finishFailed(ctx, member, result, viewOf(result)));
    }
    ctx.activity.attempt({ ...result, kind: "finished", grant: null });
  }
  return renderCurrent(ctx, interaction, member, result, viewOf(result));
}

const handleAnswer = (
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
  member: Member,
  input: { sessionId: string; questionIndex: number; choiceIndexes: number[] },
) => advance(ctx, interaction, member, input.sessionId, () => submitAnswer(ctx, member, input));

const handleChange = (
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
  member: Member,
  input: { sessionId: string; questionIndex: number; answersRevision: number; choiceIndexes: number[] },
) => advance(ctx, interaction, member, input.sessionId, () => changeAnswer(ctx, member, input), input.questionIndex);

/** 受験中だけ使う画面（途中でやめる確認、回答の変更）を開く。すでに終わった受験なら、結果を表示する。 */
async function openScreen(
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
  member: Member,
  sessionId: string,
  render: (target: SessionWithGate) => APIInteractionResponseCallbackData,
): Promise<APIInteractionResponse> {
  const target = await findSession(ctx, member, sessionId);
  if (!target) return sessionGone();
  if (target.session.status !== "in_progress") return renderCurrent(ctx, interaction, member, target);
  if (target.session.previewLabel !== null) {
    return handlePreview(ctx, interaction, member, target, async () => target, render);
  }
  return updateMessage(render(target));
}

export async function handleComponent(
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
): Promise<APIInteractionResponse> {
  if (!interaction.guild_id || !interaction.member) throw new UserFacingError("This can only be used in a server.");
  const member: Member = {
    guildId: interaction.guild_id,
    userId: interaction.member.user.id,
    roles: interaction.member.roles,
    permissions: BigInt(interaction.member.permissions),
  };
  const [namespace, action, id, first, second, third] = interaction.data.custom_id.split(":");
  if (namespace !== "quiz" || !id) throw new UserFacingError(UNKNOWN_ACTION);

  switch (action) {
    case "start":
      return handleStart(ctx, interaction, member, id);
    case "ans":
      return handleAnswer(ctx, interaction, member, {
        sessionId: id,
        questionIndex: Number(first),
        choiceIndexes: [Number(second)],
      });
    case "sel": {
      if (interaction.data.component_type !== ComponentType.StringSelect) break;
      const choiceIndexes = interaction.data.values.map(Number);
      return handleAnswer(ctx, interaction, member, { sessionId: id, questionIndex: Number(first), choiceIndexes });
    }
    case "giveup":
      return openScreen(ctx, interaction, member, id, giveUpMessage);
    case "giveup-yes":
      return advance(ctx, interaction, member, id, () =>
        // answersRevision のない、旧バージョンが表示した確認にも応じる
        giveUp(ctx, member, { sessionId: id, questionIndex: Number(first), answersRevision: Number(second ?? 0) }),
      );
    case "edit": {
      if (interaction.data.component_type !== ComponentType.StringSelect) break;
      const question = Number(interaction.data.values[0]);
      return openScreen(ctx, interaction, member, id, (target) => editMessage(target, question));
    }
    case "change":
      return handleChange(ctx, interaction, member, {
        sessionId: id,
        questionIndex: Number(first),
        answersRevision: Number(second),
        choiceIndexes: [Number(third)],
      });
    case "change-sel": {
      if (interaction.data.component_type !== ComponentType.StringSelect) break;
      const choiceIndexes = interaction.data.values.map(Number);
      return handleChange(ctx, interaction, member, {
        sessionId: id,
        questionIndex: Number(first),
        answersRevision: Number(second),
        choiceIndexes,
      });
    }
    case "submit":
      return advance(ctx, interaction, member, id, () => submitQuiz(ctx, member, { sessionId: id, answersRevision: Number(first) }));
    case "check":
    case "resume":
    case "review":
    case "grant": {
      const target = await findSession(ctx, member, id);
      if (!target) return sessionGone();
      const targets = claimableRoles(target, ctx.now());
      if (action === "grant" && targets && needsRoleChanges(targets, target.session.roleProgress, member.roles)) {
        return defer(ctx, interaction, "update", () => deliverRoles(ctx, member, target));
      }
      // 提出前の画面のページ番号は、提出後の解説のページには使わない
      const page = (action === "check") === (target.session.status === "in_progress") ? Number(first) || 0 : 0;
      return renderCurrent(ctx, interaction, member, target, { page });
    }
  }
  throw new UserFacingError(UNKNOWN_ACTION);
}
