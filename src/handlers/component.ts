import {
  ComponentType,
  type APIInteractionResponse,
  type APIMessageComponentInteraction,
} from "discord-api-types/v10";
import { ephemeralReply, sessionMessage, truncate, updateMessage } from "../discord/messages";
import { grantRole } from "../discord/rest";
import { QuizNotReadyError, UserFacingError, UNKNOWN_ACTION } from "../errors";
import type { Gate } from "../db/schema";
import { findGateById } from "../services/gates";
import {
  earnedRoleId,
  findSession,
  startGateSession,
  startPractice,
  submitAnswer,
  type SessionWithGate,
} from "../services/sessions";
import type { HandlerContext } from "./context";

interface Member {
  guildId: string;
  userId: string;
  roles: string[];
}

const sessionGone = () =>
  updateMessage({
    content:
      "This attempt has ended. The quiz may have been changed, or 24 hours may have passed since you started. Press **Start quiz** on the panel to start again.",
  });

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

async function handleStart(ctx: HandlerContext, member: Member, gateId: string): Promise<APIInteractionResponse> {
  const gate = await findGateById(ctx.db, member.guildId, gateId);
  if (!gate) throw new UserFacingError("This quiz no longer exists. Please let a server admin know.");
  const participant = { guildId: member.guildId, userId: member.userId };
  if (member.roles.includes(gate.roleId)) {
    const session = await startOrExplain(ctx, gate, startPractice(ctx, participant, gate));
    return ephemeralReply({
      content: `You already have <@&${gate.roleId}>, so you don't need to take this quiz again. You can still play it for fun.`,
      ...sessionMessage({ session, gate }),
    });
  }

  const result = await startOrExplain(ctx, gate, startGateSession(ctx, participant, gate));
  if (result.kind === "cooldown") {
    return ephemeralReply(`⏳ You can try this quiz again <t:${Math.ceil(result.until.getTime() / 1000)}:R>.`);
  }
  const resumed = result.kind === "resumed" && result.session.currentIndex > 0;
  return ephemeralReply({
    ...(resumed && { content: "Picking up where you left off." }),
    ...sessionMessage({ session: result.session, gate }),
  });
}

/** 合格で受け取れるロールをまだ持っていない状態か */
const lacksEarnedRole = (target: SessionWithGate, member: Member) => {
  const roleId = earnedRoleId(target);
  return roleId !== null && !member.roles.includes(roleId);
};

const NOT_GRANTED = "Press the button below to get it.";

/** 受け取れるロールがあれば付与し、結果を表示する */
async function grantAndRender(ctx: HandlerContext, member: Member, target: SessionWithGate) {
  const roleId = earnedRoleId(target);
  const grantError = roleId && (await grantRole(ctx, { guildId: member.guildId, userId: member.userId, roleId }));
  return updateMessage(sessionMessage(target, { grantError }));
}

async function handleAnswer(
  ctx: HandlerContext,
  member: Member,
  input: { sessionId: string; questionIndex: number; choiceIndexes: number[] },
): Promise<APIInteractionResponse> {
  const result = await submitAnswer(ctx, { guildId: member.guildId, userId: member.userId }, input);
  if (!result) return sessionGone();
  if (result.justPassed) return grantAndRender(ctx, member, result);
  return updateMessage(sessionMessage(result, { grantError: lacksEarnedRole(result, member) ? NOT_GRANTED : null }));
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
  };
  const [namespace, action, id, first, second] = interaction.data.custom_id.split(":");
  if (namespace !== "quiz" || !id) throw new UserFacingError(UNKNOWN_ACTION);

  switch (action) {
    case "start":
      return handleStart(ctx, member, id);
    case "ans":
      return handleAnswer(ctx, member, { sessionId: id, questionIndex: Number(first), choiceIndexes: [Number(second)] });
    case "sel": {
      if (interaction.data.component_type !== ComponentType.StringSelect) break;
      const choiceIndexes = interaction.data.values.map(Number);
      return handleAnswer(ctx, member, { sessionId: id, questionIndex: Number(first), choiceIndexes });
    }
    case "review":
    case "grant": {
      const target = await findSession(ctx, member, id);
      if (!target) return sessionGone();
      const lacksRole = lacksEarnedRole(target, member);
      if (action === "grant" && lacksRole) return grantAndRender(ctx, member, target);
      return updateMessage(
        sessionMessage(target, { page: Number(first) || 0, grantError: lacksRole ? NOT_GRANTED : null }),
      );
    }
  }
  throw new UserFacingError(UNKNOWN_ACTION);
}
