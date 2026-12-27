import type { APIInteractionResponseCallbackData } from "discord-api-types/v10";
import type { Gate } from "../db/schema";
import type { QuizPackInput } from "../quiz/format";
import { sameCategory, type GateRule } from "../quiz/rules";
import { deletionTime, type OrphanNotice } from "../services/orphans";
import { GRANT_DAYS, grantDeadline } from "../services/retention";
import { isRemoved, isSingleRole, targetsOf, type FailOutcome, type RoleProgress, type RoleTargets } from "../services/roles";
import type { LogSettings } from "../services/settings";
import type { LoggedSession } from "../services/timeouts";
import { GATE_FLAGS, LOG_CHANNELS, practiceLabel, roleLines } from "./admin-messages";
import {
  COLOR,
  describeFailOutcome,
  describeRoleProgress,
  escapeMarkdown,
  formatDuration,
  formatFailAction,
  formatPass,
  formatRoles,
  formatTimeLimit,
  joinLines,
  truncate,
} from "./messages";

/*
 * 合否と管理操作のログの文面。クイズの問題・選択肢・正解・回答とファイルの内容は載せない。
 * 埋め込みの中のメンションは通知されないが、念のため allowed_mentions でも禁止する。
 */

type Message = APIInteractionResponseCallbackData;

/** 利用者が決めた文字列で、行を足したり、メンションやリンクに見せかけたりできないようにする */
export const plain = (value: string, max = 100): string =>
  escapeMarkdown(truncate(value.replace(/[\s\p{Cc}\u202A-\u202E\u2066-\u2069]+/gu, " ").trim(), max));

/** 退出して名前が表示されなくなっても分かるよう、ID も示す */
export const formatUser = (userId: string): string => `<@${userId}> (\`${userId}\`)`;

const formatTime = (date: Date) => `<t:${Math.floor(date.getTime() / 1000)}:F>`;

const logMessage = (title: string, color: number, lines: string[], at: Date, footer?: string): Message => ({
  embeds: [
    {
      title: truncate(title, 256),
      description: joinLines(lines),
      color,
      timestamp: at.toISOString(),
      ...(footer && { footer: { text: footer } }),
    },
  ],
  allowed_mentions: { parse: [] },
});

// ---- 合否 ------------------------------------------------------------------

/** `pending` は、ほかのリクエストが付与の処理中など、この処理では付与を試していないこと */
export type GrantOutcome =
  | { status: "pending" }
  /** `kept` は、受け取ったロールをその後に失っていたため、旧ロールを外さずに終えたこと */
  | { status: "granted"; targets: RoleTargets; progress: RoleProgress; kept: boolean }
  /** 一部だけ済んでいることもある */
  | { status: "failed"; targets: RoleTargets; progress: RoleProgress; reason: string };

export interface AttemptEvent {
  /** `retry` は、合格した後の付与の再試行 */
  kind: "finished" | "retry";
  session: LoggedSession;
  gate: Gate | null;
  /** 不合格なら null */
  grant: GrantOutcome | null;
  /** 不合格時の動作の結果。動作がないか、行っていなければ省略する */
  failure?: FailOutcome | null;
}

const isSingle = (grant: GrantOutcome | null): boolean => !grant || grant.status === "pending" || isSingleRole(grant.targets);

function describeGrant(grant: GrantOutcome, session: LoggedSession, at: Date): string[] {
  const deadline = grantDeadline(session);
  const retry = (canRetry: string, limits = "") =>
    deadline > at
      ? `The member can ${canRetry} without retaking the quiz until ${formatTime(deadline)}${limits}.`
      : `The ${GRANT_DAYS} days after passing are over, so the member has to pass again.`;
  if (grant.status !== "pending" && !isSingleRole(grant.targets)) {
    const { targets, progress } = grant;
    if (grant.status === "failed") {
      // 補足の行は、受験者に見せるためのもの
      const reasons = grant.reason.split("\n").filter((line) => !line.startsWith("-# "));
      return [
        "Roles:",
        ...describeRoleProgress(targets, progress),
        `⚠️ Not finished. ${retry("continue", ", unless the gate's roles change")}`,
        `Reason: ${reasons.join("\n")}`,
      ];
    }
    // 旧ロールを外さずに終えたときは、残りの処理があるように見せない
    const remove = targets.remove.filter((id) => isRemoved(progress[id]));
    return [
      "Roles:",
      ...describeRoleProgress({ ...targets, remove }, progress),
      ...(grant.kept
        ? ["⚠️ The member no longer has every role given for this pass, so nothing more was changed. They have to pass again."]
        : []),
    ];
  }
  switch (grant.status) {
    case "granted":
      return [`Role: ✅ ${formatRoles(grant.targets.grant)} given`];
    case "failed":
      return [
        `Role: ⚠️ ${formatRoles(grant.targets.grant)} not given. ${retry("try to get it again")}`,
        // 2行目以降は受験者に見せる補足のため載せない
        `Reason: ${grant.reason.split("\n")[0]}`,
      ];
    case "pending":
      return ["Role: ⏳ not confirmed yet"];
  }
}

/** 不合格時の動作の結果。補足の行（-#）は、受験者に見せるためのもの */
function describeFailure({ session, gate, failure }: AttemptEvent): string[] {
  if (failure) return describeFailOutcome(failure).flatMap((line) => line.split("\n")).filter((line) => !line.startsWith("-# "));
  // 本人の操作で気付いた時間切れではないため、行っていない。後から変えた設定は、この受験には関係ない
  const skipped = session.endReason === "timed_out" && gate && gate.failAction !== "none" && gate.revision === session.gateRevision;
  return skipped ? [`On failure: ⚠️ ${formatFailAction(gate)} was not applied, because the member did not come back before the time-out was recorded.`] : [];
}

const END_REASONS = { timed_out: "⌛ Ran out of time", gave_up: "🏳️ Gave up" } as const;

export function attemptLogMessage(event: AttemptEvent, at: Date): Message {
  const { kind, session, gate, grant } = event;
  const passed = session.status === "passed";
  const failed = grant?.status === "failed";
  const result = passed ? "✅ Passed" : "❌ Not passed";
  const single = isSingle(grant);
  const title =
    kind === "finished"
      ? result
      : failed
        ? single
          ? "⚠️ Role not given"
          : "⚠️ Roles not fully updated"
        : single
          ? "✅ Role given after a retry"
          : "✅ Role update finished after a retry";
  const percent = session.total ? ` (${Number(((session.score / session.total) * 100).toFixed(1))}%)` : "";
  return logMessage(
    title,
    failed ? COLOR.warning : passed ? COLOR.success : COLOR.failure,
    [
      `Gate: **${plain(gate?.title ?? "Unknown")}**`,
      `Member: ${formatUser(session.userId)}`,
      `Score: **${session.score} / ${session.total}**${percent}`,
      ...(session.endReason
        ? [`Reason: ${END_REASONS[session.endReason]} (${session.currentIndex} of ${session.total} answered)`]
        : []),
      `${passed ? "Passed" : "Finished"}: ${formatTime(session.finishedAt ?? at)}`,
      ...(grant ? describeGrant(grant, session, at) : []),
      ...describeFailure(event),
    ],
    at,
    session.gateId ? `Gate ID: ${session.gateId}` : undefined,
  );
}

// ---- 管理操作 --------------------------------------------------------------

export interface AdminAction {
  title: string;
  gate?: Pick<Gate, "id" | "title">;
  details?: string[];
}

export const adminLogMessage = ({ title, gate, details = [] }: AdminAction, userId: string, at: Date): Message =>
  logMessage(
    title,
    COLOR.info,
    [`By: ${formatUser(userId)}`, `When: ${formatTime(at)}`, ...(gate ? [`Gate: **${plain(gate.title)}**`] : []), ...details],
    at,
    gate && `Gate ID: ${gate.id}`,
  );

// ---- 使われなくなったゲートの整理 ------------------------------------------

/** 自動削除の予約の通知と再通知。取り消し方も示す */
export function orphanNoticeMessage({ gate, stage }: OrphanNotice, at: Date): Message {
  const deletesAt = deletionTime(gate)!;
  return logMessage(
    stage === 1 ? "🗑 Gate stopped: its start panels were deleted" : "⏰ Reminder: this gate will be deleted",
    COLOR.warning,
    [
      `Gate: **${plain(gate.title)}**`,
      `Every start panel on record for this gate was deleted from Discord, so new attempts are stopped (since ${formatTime(gate.orphanedAt!)}).`,
      `**Will be deleted:** ${formatTime(deletesAt)} (<t:${Math.floor(deletesAt.getTime() / 1000)}:R>), together with its attempt records. Roles already given are kept.`,
      "",
      "**To keep it**, open the gate under **Manage gates** and use one of these:",
      "• **Post start panel**: puts it back in use",
      "• **Cancel deletion**: cancels this deletion only",
      "• **Keep gate**: never stops or deletes it automatically",
      "",
      "If a start panel is still posted somewhere, press **Start quiz** on it. That also cancels the deletion.",
      "If you no longer need the gate, there is nothing to do.",
    ],
    at,
    `Gate ID: ${gate.id}`,
  );
}

export const orphanDeletedMessage = (gate: Gate, at: Date): Message =>
  logMessage(
    "🗑 Unused gate deleted automatically",
    COLOR.info,
    [
      `Gate: **${plain(gate.title)}**`,
      `Its start panels were found deleted ${formatTime(gate.orphanedAt!)}, and were checked again just before the deletion.`,
      "Its attempt records were deleted too. Roles already given are kept.",
    ],
    at,
    `Gate ID: ${gate.id}`,
  );

const role = (id: string | null) => (id ? `<@&${id}>` : "None");
const roles = (ids: string[]) => formatRoles(ids) || "None";
const onOff = (value: boolean) => (value ? "On" : "Off");

export const describeGate = roleLines;

export function describeGateChanges(before: Gate, after: Gate): string[] {
  const changed = (label: string, from: string, to: string) => (from === to ? [] : [`${label}: ${from} → ${to}`]);
  const [from, to] = [targetsOf(before), targetsOf(after)];
  const countOf = (rules: GateRule[], rule: GateRule) => rules.find((other) => sameCategory(other, rule))?.count ?? 0;
  const rules = [...before.rules, ...after.rules.filter((rule) => !before.rules.some((other) => sameCategory(other, rule)))];
  const lines = [
    // 省略や記号の扱いで同じ表示になる変更も落とさないよう、元の値で比べる
    ...(before.title === after.title ? [] : [`Title: ${plain(before.title)} → ${plain(after.title)}`]),
    ...(before.description === after.description ? [] : ["Description: changed"]),
    ...changed(from.grant.length + to.grant.length > 2 ? "Roles to grant" : "Role to grant", roles(from.grant), roles(to.grant)),
    ...changed("Roles to remove after passing", roles(from.remove), roles(to.remove)),
    ...changed("Required role", role(before.requiredRoleId), role(after.requiredRoleId)),
    ...changed("Pass condition", formatPass(before), formatPass(after)),
    ...changed("On failure", formatFailAction(before), formatFailAction(after)),
    ...changed("Retry cooldown", formatDuration(before.cooldownSeconds), formatDuration(after.cooldownSeconds)),
    ...changed("Time limit", formatTimeLimit(before), formatTimeLimit(after)),
    ...GATE_FLAGS.flatMap(({ key, label }) => changed(label, onOff(before[key]), onOff(after[key]))),
    ...rules.flatMap((rule) =>
      changed(`Questions from ${plain(practiceLabel(rule))}`, String(countOf(before.rules, rule)), String(countOf(after.rules, rule))),
    ),
  ];
  return lines.length > 0 ? lines : ["Saved again with the same settings. Anyone partway through the quiz has to start over."];
}

/** `next` が null なら削除。`broken` は、この変更で出題できなくなったゲートの名前 */
export function describePackChange(
  current: { name: string; slug: string } | undefined,
  next: QuizPackInput | null,
  broken: string[],
): AdminAction {
  const pack = next ?? current!;
  return {
    title: `Quiz pack ${!next ? "deleted" : current ? "updated" : "added"}`,
    details: [
      `Pack: **${plain(pack.name)}** (${plain(pack.slug)})`,
      ...(next && current && current.name !== next.name ? [`Previous name: ${plain(current.name)}`] : []),
      ...(next ? [`Questions: ${next.questions.length}`] : []),
      ...(broken.length > 0 ? ["⚠️ Gates that can't be started because of this:", ...broken.map((title) => `• ${plain(title)}`)] : []),
    ],
  };
}

export function describeLogSettings(before: LogSettings, after: LogSettings): string[] {
  const channel = (id: string | null) => (id ? `<#${id}>` : "Off");
  return [
    ...Object.values(LOG_CHANNELS).flatMap(({ key, name }) =>
      before[key] === after[key] ? [] : [`${name}: ${channel(before[key])} → ${channel(after[key])}`],
    ),
    ...(before.alertRoleId === after.alertRoleId ? [] : [`Alert role: ${role(before.alertRoleId)} → ${role(after.alertRoleId)}`]),
  ];
}
