import {
  ComponentType,
  type APIInteractionResponse,
  type APIMessageComponentInteraction,
} from "discord-api-types/v10";
import { ephemeralReply, sessionMessage, truncate, updateMessage } from "../discord/messages";
import { grantRole } from "../discord/rest";
import { QuizNotReadyError, UserFacingError } from "../errors";
import { findGateById } from "../services/gates";
import { findSession, startGateSession, submitAnswer, type SessionWithGate } from "../services/sessions";
import type { HandlerContext } from "./context";

interface Member {
  guildId: string;
  userId: string;
  roles: string[];
}

const sessionGone = () => updateMessage({ content: "This quiz is no longer valid. Please start again from the panel." });

async function handleStart(ctx: HandlerContext, member: Member, gateId: string): Promise<APIInteractionResponse> {
  const gate = await findGateById(ctx.db, member.guildId, gateId);
  if (!gate) throw new UserFacingError("This quiz is not available right now.");
  if (member.roles.includes(gate.roleId)) return ephemeralReply("You are already verified.");

  const result = await startGateSession(ctx, { guildId: member.guildId, userId: member.userId }, gate).catch((error) => {
    if (error instanceof QuizNotReadyError) {
      ctx.report({
        title: truncate(`Quiz cannot be started: ${gate.title}`, 200),
        cause: error.message,
        critical: {
          key: `questions:${gate.id}`,
          action: "Nobody can take this quiz. Revise **Questions** of the gate, or add questions with **Upload quiz**.",
        },
      });
    }
    throw error;
  });
  if (result.kind === "cooldown") {
    return ephemeralReply(`You cannot retry yet. Please try again <t:${Math.ceil(result.until.getTime() / 1000)}:R>.`);
  }
  return ephemeralReply(sessionMessage({ session: result.session, gate }));
}

/** 本番の受験に合格しているのにロールがない状態か */
const lacksEarnedRole = ({ session, gate }: SessionWithGate, member: Member) =>
  session.status === "passed" && !session.isPreview && gate !== null && !member.roles.includes(gate.roleId);

const NOT_GRANTED = "Please try again with the button below.";

async function grantAndRender(ctx: HandlerContext, member: Member, target: SessionWithGate) {
  const grantError = await grantRole(ctx, {
    guildId: member.guildId,
    userId: member.userId,
    roleId: target.gate!.roleId,
  });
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
  if (namespace !== "quiz" || !id) throw new UserFacingError("Unknown action.");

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
      const target = await findSession(ctx.db, member, id);
      if (!target) return sessionGone();
      const lacksRole = lacksEarnedRole(target, member);
      if (action === "grant" && lacksRole) return grantAndRender(ctx, member, target);
      return updateMessage(
        sessionMessage(target, { page: Number(first) || 0, grantError: lacksRole ? NOT_GRANTED : null }),
      );
    }
  }
  throw new UserFacingError("Unknown action.");
}
