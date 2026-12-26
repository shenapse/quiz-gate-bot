import {
  ComponentType,
  type APIInteractionResponse,
  type APIMessageComponentInteraction,
} from "discord-api-types/v10";
import { ephemeralReply, sessionMessage, updateMessage } from "../discord/messages";
import { grantRole } from "../discord/rest";
import { UserFacingError } from "../errors";
import { findGateById } from "../services/gates";
import { findSession, startGateSession, startPractice, submitAnswer, type SessionWithGate } from "../services/sessions";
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
  const participant = { guildId: member.guildId, userId: member.userId };
  if (member.roles.includes(gate.roleId)) {
    const session = await startPractice(ctx, participant, gate);
    return ephemeralReply({
      content: `You already have <@&${gate.roleId}>, so you don't need to take this quiz again. You can still play it for fun.`,
      ...sessionMessage({ session, gate }),
    });
  }

  const result = await startGateSession(ctx, participant, gate);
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
  const grantError = await grantRole(ctx.fetch, ctx.env.DISCORD_BOT_TOKEN, {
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
