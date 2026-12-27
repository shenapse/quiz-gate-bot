import type { APIInteractionResponseCallbackData } from "discord-api-types/v10";
import type { Gate } from "../db/schema";
import { sessionMessage, truncate, type ViewOptions } from "../discord/messages";
import { banMember, changeRole, kickMember, limitRequests, loadTargetRoles } from "../discord/rest";
import { withoutExpiredDetails } from "../services/retention";
import { failRolesOf, type FailOutcome, type RoleProgress } from "../services/roles";
import type { SessionWithGate } from "../services/sessions";
import type { HandlerContext } from "./context";
import { describeFailures } from "./delivery";

/*
 * 本番の不合格が決まった人への動作（ロールの付与、キック、BAN）。
 * - 受験を不合格として終了させる書き込みは1回しか成功しないため、それに成功した呼び出しだけがここを呼び、1回だけ実行する
 * - 合格者へのロールの付与と違い、失敗しても再試行しない。結果は本人の画面と合否のログに残す
 * - 時間切れは、本人の操作で気付いたときだけ対象にする。定期整理や管理者の操作で記録したときは行わない
 */

interface Member {
  guildId: string;
  userId: string;
  /** 操作した時点のロール */
  roles: string[];
}

/** 新しい付与を始めてよい時間。最後の付与（8秒）と結果の表示（8秒）を合わせて、応答後に処理を続けられる30秒に収める */
const ROLE_BUDGET_MS = 10_000;
/** 通信回数の上限。結果の表示とログの投稿を合わせて、Workers の無料プランの上限（50回）に収める */
const MAX_REQUESTS = 28;
/** 1つのロールの付与に必要な通信回数（付与と、結果が分からないときの確認を、それぞれ最大3回） */
const REQUESTS_PER_ROLE = 6;

async function giveRoles(base: HandlerContext, { guildId, userId, roles: held }: Member, roleIds: string[]): Promise<FailOutcome> {
  const progress: RoleProgress = Object.fromEntries(roleIds.filter((id) => held.includes(id)).map((id) => [id, "held"]));
  const missing = roleIds.filter((id) => !progress[id]);
  const outcome = (reason: string | null): FailOutcome => ({ action: "role", roleIds, progress, reason });
  if (missing.length === 0) return outcome(null);

  const { ctx, remaining } = limitRequests(base, MAX_REQUESTS);
  const deadline = ctx.now().getTime() + ROLE_BUDGET_MS;
  const roles = await loadTargetRoles(ctx, "fail", guildId, missing);
  if (!(roles instanceof Map)) return outcome(roles.reason);
  const failures: { roleId: string; reason: string }[] = [];
  for (const roleId of missing) {
    if (remaining() < REQUESTS_PER_ROLE || ctx.now().getTime() >= deadline) {
      failures.push({ roleId, reason: "The bot ran out of time. Please let a server admin know." });
      break;
    }
    const failure = await changeRole(ctx, "fail", { guildId, userId, roleId }, roles.get(roleId), deadline);
    progress[roleId] = failure ? "failed" : "granted";
    if (failure) failures.push({ roleId, reason: failure.reason });
    if (failure?.stop) break;
  }
  return outcome(failures.length > 0 ? describeFailures(failures, roleIds.length === 1) : null);
}

/** 例外は投げず、失敗も結果として返す。 */
async function runFailAction(ctx: HandlerContext, member: Member, gate: Gate): Promise<FailOutcome | null> {
  const { failAction } = gate;
  if (failAction === "none") return null;
  try {
    if (failAction === "role") return await giveRoles(ctx, member, failRolesOf(gate));
    const remove = failAction === "kick" ? kickMember : banMember;
    const result = await remove(ctx, member.guildId, member.userId, `Quiz Gate not passed: ${truncate(gate.title, 100)}`);
    return { action: failAction, ...result };
  } catch (error) {
    ctx.report({ title: "Action on failure stopped", cause: error });
    const reason = "The bot had an internal error. Please let a server admin know.";
    return failAction === "role"
      ? { action: failAction, roleIds: failRolesOf(gate), progress: {}, reason }
      : { action: failAction, status: "failed", reason };
  }
}

/**
 * 不合格になった本番の受験について、ゲートに設定された動作を行い、合否のログに残して、結果の画面を返す。
 * 不合格にした呼び出しから、遅延応答の中で1回だけ呼ぶ。プレビューと for fun では何も行わない。
 */
export async function finishFailed(
  ctx: HandlerContext,
  member: Member,
  { session, gate }: SessionWithGate,
  view: ViewOptions = {},
): Promise<APIInteractionResponseCallbackData> {
  const real = !session.isPreview && session.status === "failed";
  const failOutcome = real && gate ? await runFailAction(ctx, member, gate) : null;
  if (real) {
    // 時間切れは、ここで投稿できなくても定期整理で投稿されるよう、記録済みの未投稿の印を使う
    if (session.endReason === "timed_out") ctx.activity.timeouts([session.id], failOutcome);
    else ctx.activity.attempt({ session, gate, kind: "finished", grant: null, failure: failOutcome });
  }
  const now = ctx.now();
  return sessionMessage({ session: withoutExpiredDetails(session, now), gate }, { ...view, failOutcome, now });
}
