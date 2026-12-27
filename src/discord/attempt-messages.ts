import { ButtonStyle, ComponentType, type APIInteractionResponseCallbackData } from "discord-api-types/v10";
import type { Gate } from "../db/schema";
import { ATTEMPTS_PER_PAGE, type Attempt, type GateStats, type MemberAttempts } from "../services/attempts";
import { ATTEMPT_DAYS, GRANT_DAYS, isGrantExpired } from "../services/retention";
import { isGranted, isRemoved, isSingleRole, sameRoleSet, targetsOf, type RoleState } from "../services/roles";
import { adminId } from "./admin-messages";
import { button, formatRoles, infoEmbed, joinLines, plural, row, truncate } from "./messages";

type Message = APIInteractionResponseCallbackData;

const { Secondary, Danger } = ButtonStyle;

const percent = (value: number) => `${Number(value.toFixed(1))}%`;
const ratio = (part: number, whole: number, noun: string) => `**${percent((part / whole) * 100)}** (${part} of ${plural(whole, noun)})`;
const time = (date: Date, style: "f" | "R" = "f") => `<t:${Math.floor(date.getTime() / 1000)}:${style}>`;
/** 待機が終わる前の時刻を示さないよう、切り上げる */
const deadline = (date: Date) => {
  const seconds = Math.ceil(date.getTime() / 1000);
  return `<t:${seconds}:f> (<t:${seconds}:R>)`;
};

const memberSelect = (gate: Gate) =>
  row({ type: ComponentType.UserSelect, custom_id: adminId.chooseMember(gate.id), placeholder: "Select a member to see their attempts" });

const COUNTED = "Attempts that ran out of time or were given up count as not passed.";
const EXCLUDED = "Unfinished attempts, previews and for-fun quizzes are not counted.";

export function statsScreen(gate: Gate, stats: GateStats): Message {
  const { members, passedMembers, attempts, passes, averageScore, firstFinishedAt, lastFinishedAt } = stats;
  const lines =
    attempts === 0
      ? [`Nobody has finished this quiz in the last ${ATTEMPT_DAYS} days.`, `\n-# ${EXCLUDED}`]
      : [
          `Period: last ${ATTEMPT_DAYS} days`,
          `First and last attempt: ${time(firstFinishedAt!)} to ${time(lastFinishedAt!)}`,
          "",
          `Members: **${members}**`,
          `Attempts: **${attempts}**`,
          `Pass rate (attempts): ${ratio(passes, attempts, "attempt")}`,
          `Pass rate (members): ${ratio(passedMembers, members, "member")}`,
          `Average score: **${percent(averageScore ?? 0)}** correct (over ${plural(attempts, "attempt")})`,
          `Average attempts per member: **${Number((attempts / members).toFixed(2))}**`,
          "",
          `-# Only attempts finished in the last ${ATTEMPT_DAYS} days are counted. Older ones are deleted. ${COUNTED} ${EXCLUDED}`,
          "-# The average score is the average of each attempt's percentage, so attempts with different numbers of questions count equally. Passes are based on the pass condition at the time.",
        ];
  return {
    ...infoEmbed(`Attempts: ${truncate(gate.title, 100)}`, lines.join("\n")),
    components: [memberSelect(gate), row(button(adminId.gate(gate.id), "Back", Secondary))],
  };
}

function describeGrant(gate: Gate, attempt: Attempt, now: Date): string {
  const { roleId, grantStatus, roleProgress } = attempt;
  const targets = targetsOf({ ...attempt, roleId: roleId ?? "" });
  if (roleId && !isSingleRole(targets)) {
    const inState = (ids: string[], state: RoleState) => ids.filter((id) => roleProgress[id] === state);
    const removed = inState(targets.remove, "removed");
    const missing = targets.grant.filter((id) => !isGranted(roleProgress[id]));
    const given = targets.grant.filter((id) => !missing.includes(id));
    // 手動で付与されて終わったものは、ロールごとの記録がない
    if (grantStatus === "granted") return [`${formatRoles(targets.grant)} given`, ...(removed.length ? [`${formatRoles(removed)} removed`] : [])].join(", ");
    const done = [
      ...(given.length ? [`${formatRoles(given)} given`] : []),
      ...(removed.length ? [`${formatRoles(removed)} removed`] : []),
    ].join(", ");
    if (grantStatus === null || !sameRoleSet(attempt, gate)) {
      return `${done || "no role given"}, and this pass can't be used any more`;
    }
    if (isGrantExpired(attempt, now)) return `${done || "no role given"}, and the ${GRANT_DAYS} days to finish are over`;
    const unremoved = targets.remove.filter((id) => !isRemoved(roleProgress[id]));
    return [
      ...(done ? [done] : []),
      ...(missing.length ? [`⚠️ ${formatRoles(missing)} not given yet`] : []),
      ...(unremoved.length ? [`⚠️ ${formatRoles(unremoved)} not removed yet`] : []),
    ].join(", ");
  }
  if (grantStatus === "granted") return `<@&${roleId}> given`;
  if (grantStatus === null) return "no role given for this pass (or not recorded)";
  if (!sameRoleSet(attempt, gate)) return "role not given, and the gate's role has changed since";
  return isGrantExpired(attempt, now) ? `<@&${roleId}> not given, and the ${GRANT_DAYS} days to get it are over` : `⚠️ <@&${roleId}> not given yet`;
}

const END_REASONS = { timed_out: "⌛ ran out of time", gave_up: "🏳️ gave up" } as const;

function describeAttempt(gate: Gate, attempt: Attempt, number: number, now: Date): string {
  const { status, endReason, score, total, finishedAt, cooldownWaivedAt } = attempt;
  const passed = status === "passed";
  return [
    `**#${number}** ${passed ? "✅ Passed" : "❌ Not passed"}`,
    `${score} / ${total}${total ? ` (${percent((score / total) * 100)})` : ""}`,
    ...(endReason ? [END_REASONS[endReason]] : []),
    ...(finishedAt ? [time(finishedAt)] : []),
    ...(passed ? [describeGrant(gate, attempt, now)] : []),
    ...(cooldownWaivedAt ? [`cooldown cleared ${time(cooldownWaivedAt)}`] : []),
  ].join(" • ");
}

export function memberScreen(gate: Gate, member: MemberAttempts, now: Date): Message {
  const { userId, attempts, passes, bestScore, active, cooldown, history, page, pages } = member;
  const lines = [
    `Member: <@${userId}>`,
    `Finished attempts (last ${ATTEMPT_DAYS} days): ${attempts}${attempts ? ` (${passes} passed, best score ${percent(bestScore ?? 0)})` : ""}`,
    `In progress: ${active ? `${active.currentIndex} of ${plural(active.total, "question")} answered${active.currentIndex >= active.total ? " (not submitted yet)" : ""}, started ${time(active.startedAt)}${active.expiresAt ? `, time runs out ${time(active.expiresAt, "R")}` : ""}` : "None"}`,
    `Retry cooldown: ${cooldown ? `⏳ until ${deadline(cooldown.until)}` : "Not waiting"}`,
    "",
    ...(history.length
      ? history.map((attempt, i) => describeAttempt(gate, attempt, attempts - page * ATTEMPTS_PER_PAGE - i, now))
      : [`No finished attempts in the last ${ATTEMPT_DAYS} days.`]),
    "",
    `-# Attempts are deleted ${ATTEMPT_DAYS} days after they end, and the numbering starts from the oldest one left. Previews and for-fun quizzes are not shown. Role details are what the bot recorded, so they don't show roles that were removed later.`,
  ];
  return {
    ...infoEmbed(`Member attempts: ${truncate(gate.title, 100)}`, joinLines(lines)),
    components: [
      ...(pages > 1
        ? [
            row(
              button(adminId.member(gate.id, userId, page - 1), "Previous", Secondary, page === 0),
              button(adminId.member(gate.id, userId, page + 1), `Next (${page + 1}/${pages})`, Secondary, page === pages - 1),
            ),
          ]
        : []),
      memberSelect(gate),
      row(
        ...(cooldown ? [button(adminId.clearCooldown(gate.id, cooldown.sessionId), "Clear cooldown", Danger)] : []),
        button(adminId.attempts(gate.id), "Back to statistics", Secondary),
      ),
    ],
  };
}

export const clearCooldownScreen = (gate: Gate, userId: string, cooldown: { sessionId: string; until: Date }): Message => ({
  ...infoEmbed(
    "Clear this cooldown?",
    [
      `Gate: ${truncate(gate.title, 100)}`,
      `Member: <@${userId}>`,
      `Waiting until: ${deadline(cooldown.until)}`,
      `\nThe member can try again right away. Their attempts stay in the history and statistics for the usual ${ATTEMPT_DAYS} days, and the usual cooldown applies the next time they don't pass. The member is not notified.`,
      ...(gate.pausedAt ? ["\n⏸ This gate is paused, so they still can't start until you resume it."] : []),
      ...(gate.orphanedAt ? ["\n🗑 This gate is stopped because its start panels were deleted, so they still can't start until you post a new one."] : []),
    ].join("\n"),
  ),
  components: [
    row(
      button(adminId.confirmClearCooldown(gate.id, cooldown.sessionId), "Clear cooldown", Danger),
      button(adminId.member(gate.id, userId), "Cancel", Secondary),
    ),
  ],
});
