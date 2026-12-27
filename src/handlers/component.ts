import {
  ComponentType,
  type APIInteractionResponse,
  type APIInteractionResponseCallbackData,
  type APIMessageComponentInteraction,
} from "discord-api-types/v10";
import type { GrantOutcome } from "../discord/activity-messages";
import {
  editMessage,
  ephemeralReply,
  giveUpMessage,
  sessionMessage,
  truncate,
  updateMessage,
  type ViewOptions,
} from "../discord/messages";
import { grantRole } from "../discord/rest";
import { QuizNotReadyError, UserFacingError, UNKNOWN_ACTION } from "../errors";
import type { Gate } from "../db/schema";
import { findGateById } from "../services/gates";
import { listCategoriesOf } from "../services/packs";
import {
  changeAnswer,
  claimableRoleId,
  claimGrant,
  earnedRoleId,
  findPendingPass,
  findSession,
  giveUp,
  isGrantInProgress,
  lacksRequiredRole,
  releaseGrant,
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
import { refreshClickedPanel } from "./panels";
import { assertCanAccessQuestions, assertCanManageGate, assertManager } from "./permissions";

interface Member {
  guildId: string;
  userId: string;
  roles: string[];
  permissions: bigint;
}

const SESSION_GONE =
  "This attempt has ended. The quiz may have been changed, or 24 hours may have passed since you started. Press **Start quiz** on the panel to start again.";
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
  const gate = await findGateById(ctx.db, member.guildId, gateId);
  ctx.waitUntil(
    refreshClickedPanel(ctx, interaction.message, member.guildId, gateId, gate).catch((error) =>
      ctx.report({ title: "Start panel update failed", cause: error }),
    ),
  );
  if (!gate) throw new UserFacingError("This quiz no longer exists. Please let a server admin know.");
  const participant = { guildId: member.guildId, userId: member.userId };
  if (member.roles.includes(gate.roleId)) {
    // 付与の成功を記録できていなかった場合や手動で付与された場合も、後の剥奪を合格で取り消せないようにする
    await settleGrants(ctx.db, participant, gate.id, gate.roleId);
    assertHasRequiredRole(gate, member);
    const session = await startOrExplain(ctx, gate, startPractice(ctx, participant, gate));
    return ephemeralReply({
      content: `You already have <@&${gate.roleId}>, so you don't need to take this quiz again. You can still play it for fun.`,
      ...sessionMessage({ session, gate }),
    });
  }

  const passed = await findPendingPass(ctx.db, participant, gate);
  if (passed) {
    return defer(ctx, interaction, "reply", async () => ({
      content: "You already passed this quiz, so you don't need to take it again.",
      ...(await deliverRole(ctx, member, { session: passed, gate })),
    }));
  }

  assertHasRequiredRole(gate, member);
  const result = await startOrExplain(ctx, gate, startGateSession(ctx, participant, gate));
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
      : undefined;
  return ephemeralReply({
    ...(content && { content }),
    ...sessionMessage({ session: result.session, gate }),
  });
}

const NOT_GRANTED = "Press the button below to get it.";
const IN_PROGRESS = "The bot is already giving it to you. If you still don't have it in a minute, press the button below.";

/** 受け取れるロールをまだ付与できていない理由。受け取れるロールがなければ null。 */
function explainPending(ctx: HandlerContext, member: Member, target: SessionWithGate): string | null {
  if (!claimableRoleId(target)) return null;
  if (lacksRequiredRole(target.gate!, member.roles)) {
    return `You need the <@&${target.gate!.requiredRoleId}> role to get it. Once you have that role, press the button below.`;
  }
  return isGrantInProgress(target.session, ctx.now()) ? IN_PROGRESS : NOT_GRANTED;
}

/** 付与の成功を記録する。記録に失敗しても付与は済んでいるため、利用者には成功として伝える。 */
async function recordGrant(ctx: HandlerContext, member: Member, gateId: string, roleId: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await settleGrants(ctx.db, member, gateId, roleId);
    } catch (error) {
      if (attempt >= 3) return ctx.report({ title: "Role granted, but it could not be recorded", cause: error });
      await ctx.sleep(200 * attempt);
    }
  }
}

/**
 * 合格で受け取れるロールを付与し、結果の画面を返す。時間がかかるため、遅延応答の中で呼ぶ。
 * `justPassed` は合格した直後の付与で、合格と付与の結果を1つの通知にまとめる。
 */
async function deliverRole(
  ctx: HandlerContext,
  member: Member,
  target: SessionWithGate,
  justPassed = false,
): Promise<APIInteractionResponseCallbackData> {
  let grant = { status: "pending" } as GrantOutcome;
  try {
    return await giveRole(ctx, member, target, (outcome) => (grant = outcome));
  } finally {
    // 付与の途中で例外が起きても、合格は通知する
    if (justPassed) ctx.activity.attempt({ ...target, kind: "finished", grant });
    else if (grant.status !== "pending") ctx.activity.attempt({ ...target, kind: "retry", grant });
  }
}

/** `onOutcome` は、この呼び出しで付与に成功または失敗したときだけ呼ばれる。 */
async function giveRole(
  ctx: HandlerContext,
  member: Member,
  target: SessionWithGate,
  onOutcome: (outcome: GrantOutcome) => void,
): Promise<APIInteractionResponseCallbackData> {
  const claimed = await claimGrant(ctx.db, target.session.id, member.roles, ctx.now());
  if (!claimed) {
    // 直前にほかのリクエストが付与を始めたか終えた、ゲートのロールが変わった、または必要なロールを持っていない
    const latest = await findSession(ctx, member, target.session.id);
    if (!latest) return { content: SESSION_GONE };
    return sessionMessage(latest, { grantError: explainPending(ctx, member, latest) });
  }

  const roleId = claimed.roleId!;
  const grantError = await grantRole(ctx, { guildId: member.guildId, userId: member.userId, roleId });
  onOutcome(grantError ? { status: "failed", roleId, reason: grantError } : { status: "granted", roleId });
  if (grantError) {
    await releaseGrant(ctx.db, claimed).catch((error) =>
      ctx.report({ title: "Failed to reset a role grant for retrying", cause: error }),
    );
    return sessionMessage({ ...target, session: claimed }, { grantError });
  }
  await recordGrant(ctx, member, claimed.gateId!, roleId);
  return sessionMessage({ ...target, session: { ...claimed, grantStatus: "granted" } });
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

/** 付与は行わず、セッションの現在の状態を表示する。 */
async function renderCurrent(
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
  member: Member,
  { session, gate }: SessionWithGate,
  view: ViewOptions = {},
): Promise<APIInteractionResponse> {
  if (session.previewLabel !== null) {
    const target = { session, gate };
    return handlePreview(ctx, interaction, member, target, async () => target, (latest) => sessionMessage(latest, view));
  }
  const earned = earnedRoleId({ session, gate });
  const claimable = claimableRoleId({ session, gate });
  const hasRole = earned !== null && member.roles.includes(earned);
  if (hasRole) {
    if (claimable) await settleGrants(ctx.db, member, session.gateId!, claimable);
    return updateMessage(sessionMessage({ session: { ...session, grantStatus: "granted" }, gate }, view));
  }
  const grantError = explainPending(ctx, member, { session, gate });
  return updateMessage(sessionMessage({ session, gate }, { ...view, grantError, roleMissing: earned !== null, now: ctx.now() }));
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
  const result = await act();
  if (!result) return sessionGone();
  if (result.justFinished) {
    if (result.session.status === "passed") {
      return defer(ctx, interaction, "update", () => deliverRole(ctx, member, result, true));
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
      const roleId = claimableRoleId(target);
      if (action === "grant" && roleId && !member.roles.includes(roleId)) {
        return defer(ctx, interaction, "update", () => deliverRole(ctx, member, target));
      }
      // 提出前の画面のページ番号は、提出後の解説のページには使わない
      const page = (action === "check") === (target.session.status === "in_progress") ? Number(first) || 0 : 0;
      return renderCurrent(ctx, interaction, member, target, { page });
    }
  }
  throw new UserFacingError(UNKNOWN_ACTION);
}
