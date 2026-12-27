import type { APIInteractionResponseCallbackData } from "discord-api-types/v10";
import type { QuizSession } from "../db/schema";
import type { GrantOutcome } from "../discord/activity-messages";
import { formatRoles, SESSION_GONE, sessionMessage, type ResultOptions } from "../discord/messages";
import { changeRole, fetchMemberRoles, loadTargetRoles, type RoleOperation } from "../discord/rest";
import { GRANT_DAYS, grantDeadline, isGrantExpired, withoutExpiredDetails } from "../services/retention";
import { isGranted, isRemoved, isSingleRole, targetsOf, type RoleProgress, type RoleTargets } from "../services/roles";
import {
  claimableRoles,
  claimGrant,
  findSession,
  finishGrant,
  isGrantInProgress,
  lacksRoleToFinish,
  noteHeldRoles,
  releaseGrant,
  saveProgress,
  type SessionWithGate,
} from "../services/sessions";
import type { HandlerContext } from "./context";

/*
 * 合格者のロールの付与と、その後の旧ロールの解除。
 * - ロールは1つずつ変更し、メンバーのほかのロールを上書きしない
 * - 1つ変更するたびに結果を残し、失敗や中断の後は、済んでいないものだけを続ける
 * - 旧ロールを外すのは、付与するロールをすべて持っていることを Discord に確認してから
 * - 変更の直前に毎回、ゲートのロールの組と受験に必要なロールが変わっておらず、合格からの期限内であることを確認する
 */

interface Member {
  guildId: string;
  userId: string;
  /** 操作した時点のロール */
  roles: string[];
}

/** 新しい変更を始めてよい時間。最後の確認（4秒）と結果の表示（8秒）を合わせて、応答後に処理を続けられる30秒に収める */
const DELIVERY_BUDGET_MS = 14_000;
/** 新しい変更を始めてよい通信回数。結果の表示とログの投稿を合わせて、Workers の無料プランの上限（50回）に収める */
const MAX_REQUESTS = 28;

const OUT_OF_TIME = "The bot ran out of time before it could finish. Please try again to continue.";

/** 受け取れるロールの処理がまだ終わっていない理由。残りの処理がなければ null。 */
export function explainPending(ctx: HandlerContext, member: Member, target: SessionWithGate): string | null {
  const targets = claimableRoles(target, ctx.now());
  if (!targets) return null;
  const single = isSingleRole(targets);
  if (lacksRoleToFinish(target, member.roles)) {
    return `You need the <@&${target.gate!.requiredRoleId}> role to get ${single ? "it" : "them"}. Once you have that role, press the button below.`;
  }
  if (isGrantInProgress(target.session, ctx.now())) {
    return single
      ? "The bot is already giving it to you. If you still don't have it in a minute, press the button below."
      : "The bot is already updating your roles. If they are not right in a minute, press the button below.";
  }
  return single ? "Press the button below to get it." : "Press the button below to continue.";
}

/** 記録の失敗を短い間隔で再試行し、それでも失敗したら例外を投げる。 */
async function retryWrite<T>(ctx: HandlerContext, write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write();
    } catch (error) {
      if (attempt >= 3) throw error;
      await ctx.sleep(200 * attempt);
    }
  }
}

/** 同じ理由で失敗したロールをまとめる */
export function describeFailures(failures: { roleId: string; reason: string }[], single: boolean): string {
  const reasons = [...new Set(failures.map(({ reason }) => reason))];
  if (single) return reasons.join("\n");
  return reasons
    .map((reason) => `${formatRoles(failures.filter((failure) => failure.reason === reason).map(({ roleId }) => roleId))}: ${reason}`)
    .join("\n");
}

type DeliveryResult =
  /** `kept` は、受け取ったロールをその後に失っていたため、旧ロールを外さずに終えたこと */
  | { status: "finished"; kept: boolean }
  | { status: "incomplete"; reason: string }
  /** 処理の途中でゲートが変わったか削除された、または期限が過ぎたため、続けられない */
  | { status: "invalid" };

/** 残っている付与と解除を行う。`progress` は、結果に合わせて書き換える。 */
async function changeRoles(
  base: HandlerContext,
  member: Member,
  claimed: QuizSession,
  targets: RoleTargets,
  progress: RoleProgress,
): Promise<DeliveryResult> {
  const { guildId, userId } = member;
  let requests = 0;
  const ctx: HandlerContext = {
    ...base,
    fetch: (url, init) => {
      requests++;
      return base.fetch(url, init);
    },
  };
  const deadline = ctx.now().getTime() + DELIVERY_BUDGET_MS;
  const hasBudget = () => requests < MAX_REQUESTS && ctx.now().getTime() < deadline;
  /** ここまでの結果を残し、次の変更を続けてよければ true。書き込みを待つ間に期限が過ぎることもあるため、後でも確認する */
  const save = async () =>
    (await retryWrite(ctx, () => saveProgress(ctx.db, claimed, progress, member.roles, ctx.now()))) && !isGrantExpired(claimed, ctx.now());
  /** 1つの変更の再試行も、合格からの期限の前にやめる */
  const changeDeadline = Math.min(deadline, grantDeadline(claimed).getTime());
  const ungranted = () => targets.grant.filter((id) => !isGranted(progress[id]));
  const unremoved = () => targets.remove.filter((id) => !isRemoved(progress[id]));

  const remaining = [...ungranted(), ...unremoved()];
  const roles = await loadTargetRoles(ctx, ungranted().length > 0 ? "grant" : "remove", guildId, remaining);
  if (!(roles instanceof Map)) return { status: "incomplete", reason: roles.reason };

  /** 1つずつ変更する。ほかのロールでも失敗する見込みなら、残りは試さない */
  const run = async (operation: RoleOperation, ids: string[]): Promise<DeliveryResult | null> => {
    const failures: { roleId: string; reason: string }[] = [];
    for (const roleId of ids) {
      if (!hasBudget()) {
        failures.push({ roleId, reason: OUT_OF_TIME });
        break;
      }
      if (!(await save())) return { status: "invalid" };
      const failure = await changeRole(ctx, operation, { guildId, userId, roleId }, roles.get(roleId), changeDeadline);
      progress[roleId] = failure ? "failed" : operation === "grant" ? "granted" : "removed";
      if (failure) failures.push({ roleId, reason: failure.reason });
      if (failure?.stop) break;
    }
    return failures.length > 0 ? { status: "incomplete", reason: describeFailures(failures, isSingleRole(targets)) } : null;
  };

  const grantedNow = ungranted();
  const stopped = await run("grant", grantedNow);
  if (stopped) return stopped;
  if (unremoved().length === 0) {
    const lost = targets.grant.some((id) => !member.roles.includes(id) && !grantedNow.includes(id));
    return { status: "finished", kept: lost };
  }

  if (!hasBudget()) return { status: "incomplete", reason: OUT_OF_TIME };
  if (!(await save())) return { status: "invalid" };
  const held = await fetchMemberRoles(ctx, guildId, userId);
  if (!held) return { status: "incomplete", reason: "Your current roles could not be checked, so no role was removed. Please wait a moment, then try again." };
  const lost = targets.grant.filter((id) => !held.includes(id));
  if (lost.some((id) => grantedNow.includes(id))) {
    return { status: "incomplete", reason: "Your new roles could not be confirmed yet, so no role was removed. Please wait a moment, then try again." };
  }
  // 前に受け取ったロールが外されている。この合格では付け直さず、旧ロールも外さない
  if (lost.length > 0) return { status: "finished", kept: true };
  for (const id of unremoved()) if (!held.includes(id)) progress[id] = "absent";
  return (await run("remove", unremoved())) ?? { status: "finished", kept: false };
}

/**
 * 合格で受け取れるロールを付与し、設定されていれば旧ロールを外して、結果の画面を返す。
 * 時間がかかるため、遅延応答の中で呼ぶ。`justPassed` は合格した直後の処理で、合格と結果を1つの通知にまとめる。
 */
export async function deliverRoles(
  ctx: HandlerContext,
  member: Member,
  target: SessionWithGate,
  justPassed = false,
): Promise<APIInteractionResponseCallbackData> {
  let grant = { status: "pending" } as GrantOutcome;
  try {
    return await deliver(ctx, member, target, (outcome) => (grant = outcome));
  } finally {
    // 途中で例外が起きても、合格は通知する
    if (justPassed) ctx.activity.attempt({ ...target, kind: "finished", grant });
    else if (grant.status !== "pending") ctx.activity.attempt({ ...target, kind: "retry", grant });
  }
}

/** `onOutcome` は、この呼び出しで処理が終わったか失敗したときだけ呼ばれる。 */
async function deliver(
  ctx: HandlerContext,
  member: Member,
  found: SessionWithGate,
  onOutcome: (outcome: GrantOutcome) => void,
): Promise<APIInteractionResponseCallbackData> {
  const showLatest = async () => {
    const latest = await findSession(ctx, member, found.session.id);
    if (!latest) return { content: SESSION_GONE };
    return sessionMessage(latest, { grantError: explainPending(ctx, member, latest) });
  };

  const target = await noteHeldRoles(ctx.db, found, member.roles, ctx.now());
  const claimed = await claimGrant(ctx.db, target.session.id, member.roles, ctx.now());
  // 直前にほかのリクエストが処理を始めたか終えた、ゲートのロールの組が変わった、必要なロールを持っていない、または期限が過ぎた
  if (!claimed) return showLatest();

  const targets = targetsOf({ ...claimed, roleId: claimed.roleId! });
  const progress = { ...claimed.roleProgress };
  const fail = (reason: string) => onOutcome({ status: "failed", targets, progress, reason });
  const release = () =>
    releaseGrant(ctx.db, claimed, progress).catch((error) =>
      ctx.report({ title: "Failed to reset a role grant for retrying", cause: error }),
    );

  /** 処理中に期限が過ぎた問題と回答は見せない */
  const show = (session: QuizSession, options: ResultOptions) =>
    sessionMessage({ ...target, session: withoutExpiredDetails(session, ctx.now()) }, options);

  let result: DeliveryResult;
  try {
    result = await changeRoles(ctx, member, claimed, targets, progress);
  } catch (error) {
    fail("The bot had an internal error.");
    await release();
    throw error;
  }

  if (result.status === "invalid") {
    if (Object.keys(progress).some((id) => progress[id] !== claimed.roleProgress[id])) {
      fail(
        isGrantExpired(claimed, ctx.now())
          ? `The ${GRANT_DAYS} days after passing ended while the roles were being updated.`
          : "The gate was changed or deleted while the roles were being updated.",
      );
    }
    await release();
    return showLatest();
  }
  const session = { ...claimed, roleProgress: progress };
  if (result.status === "incomplete") {
    fail(result.reason);
    await release();
    // もう再試行できないため、ボタンを表示せずに再受験を案内する
    if (isGrantExpired(claimed, ctx.now())) return showLatest();
    return show(session, { grantError: result.reason });
  }

  onOutcome({ status: "granted", targets, progress, kept: result.kept });
  // 記録に失敗してもロールの変更は済んでいるため、利用者には成功として伝える
  await retryWrite(ctx, () => finishGrant(ctx.db, claimed, progress, ctx.now())).catch((error) =>
    ctx.report({ title: "Role granted, but it could not be recorded", cause: error }),
  );
  return show({ ...session, grantStatus: "granted" }, { roleMissing: result.kept });
}
