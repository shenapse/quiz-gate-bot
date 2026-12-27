import { ComponentType, type APIInteractionResponseCallbackData, type APIMessageComponentInteraction } from "discord-api-types/v10";
import type { Gate } from "../db/schema";
import { formatUser } from "../discord/activity-messages";
import { clearCooldownScreen, memberScreen, statsScreen } from "../discord/attempt-messages";
import { UNKNOWN_ACTION, UserFacingError } from "../errors";
import { findAttemptOwner, getGateStats, getMemberAttempts, waiveCooldown } from "../services/attempts";
import { findGateById } from "../services/gates";
import { settleGateTimeouts } from "../services/timeouts";
import type { HandlerContext } from "./context";
import { assertCanManageGate, type Admin } from "./permissions";

/*
 * 受験の統計・履歴の表示と、待機の解除。`gate` は操作者のサーバーのものを渡す。
 * どの操作も、残っている古い画面から使われることがあるため、毎回ゲートの権限を確認する。
 */

type Screen = Promise<APIInteractionResponseCallbackData>;

export function readMember(interaction: APIMessageComponentInteraction): string {
  if (interaction.data.component_type !== ComponentType.UserSelect) throw new UserFacingError(UNKNOWN_ACTION);
  const [userId] = interaction.data.values;
  if (!userId) throw new UserFacingError("Could not get the member.");
  return userId;
}

/** 期限の後に操作がなく、まだ終了していない受験も、時間切れの不合格として表示に含める */
async function loadMember(ctx: HandlerContext, gate: Gate, userId: string, page = 0) {
  await settleGateTimeouts(ctx.db, gate, ctx.now(), userId);
  return getMemberAttempts(ctx.db, gate, userId, page, ctx.now());
}

export async function showStats(ctx: HandlerContext, admin: Admin, gate: Gate): Screen {
  await assertCanManageGate(ctx, admin, gate);
  await settleGateTimeouts(ctx.db, gate, ctx.now());
  return statsScreen(gate, await getGateStats(ctx.db, gate, ctx.now()));
}

export async function showMember(ctx: HandlerContext, admin: Admin, gate: Gate, userId: string, page = 0): Screen {
  await assertCanManageGate(ctx, admin, gate);
  return memberScreen(gate, await loadMember(ctx, gate, userId, page), ctx.now());
}

async function requireAttemptOwner(ctx: HandlerContext, gate: Gate, sessionId: string): Promise<string> {
  const userId = await findAttemptOwner(ctx.db, gate, sessionId, ctx.now());
  if (!userId) throw new UserFacingError("Attempt not found. It may have been deleted.");
  return userId;
}

const NOTHING_CLEARED =
  "⚠️ Nothing was cleared. The cooldown already ended or was cleared, or the member took the quiz again. Here is the latest status.";

export async function askClearCooldown(ctx: HandlerContext, admin: Admin, gate: Gate, sessionId: string): Screen {
  await assertCanManageGate(ctx, admin, gate);
  const userId = await requireAttemptOwner(ctx, gate, sessionId);
  const member = await loadMember(ctx, gate, userId);
  // 画面を開いた後に再び不合格になっていれば、その待機を知らずに解除しないよう、最新の状況を先に見せる
  if (member.cooldown?.sessionId !== sessionId) return { content: NOTHING_CLEARED, ...memberScreen(gate, member, ctx.now()) };
  return clearCooldownScreen(gate, userId, member.cooldown);
}

export async function clearCooldown(ctx: HandlerContext, admin: Admin, gate: Gate, sessionId: string): Screen {
  await assertCanManageGate(ctx, admin, gate);
  const userId = await requireAttemptOwner(ctx, gate, sessionId);
  const cleared = await waiveCooldown(ctx.db, gate, { userId, sessionId }, ctx.now());
  // 権限を確認したロールと違うゲートになっていれば、記録も見せない
  if (!cleared && (await findGateById(ctx.db, gate.guildId, gate.id))?.revision !== gate.revision) {
    throw new UserFacingError("The gate was changed or deleted by someone else, so the cooldown was not cleared. Please try again.");
  }
  if (cleared) ctx.activity.admin({ title: "Cooldown cleared", gate, details: [`Member: ${formatUser(userId)}`] });
  const member = await loadMember(ctx, gate, userId);
  return { content: cleared ? "✅ Cooldown cleared. The member can try again now." : NOTHING_CLEARED, ...memberScreen(gate, member, ctx.now()) };
}
