import type { APIInteractionResponseCallbackData } from "discord-api-types/v10";
import type { Gate } from "../db/schema";
import type { QuizPackInput } from "../quiz/format";
import { sameCategory, type GateRule } from "../quiz/rules";
import type { LogSettings } from "../services/settings";
import type { LoggedSession } from "../services/timeouts";
import { GATE_FLAGS, LOG_CHANNELS, practiceLabel } from "./admin-messages";
import { COLOR, formatDuration, formatPass, formatTimeLimit, joinLines, truncate } from "./messages";

/*
 * 合否と管理操作のログの文面。クイズの問題・選択肢・正解・回答とファイルの内容は載せない。
 * 埋め込みの中のメンションは通知されないが、念のため allowed_mentions でも禁止する。
 */

type Message = APIInteractionResponseCallbackData;

/** 利用者が決めた文字列で、行を足したり、メンションやリンクに見せかけたりできないようにする */
export const plain = (value: string, max = 100): string =>
  truncate(value.replace(/[\s\p{Cc}\u202A-\u202E\u2066-\u2069]+/gu, " ").trim(), max).replace(/[\\*_~`|[\]()<>#@:]/g, "\\$&");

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
  | { status: "granted"; roleId: string }
  | { status: "failed"; roleId: string; reason: string };

export interface AttemptEvent {
  /** `retry` は、合格した後の付与の再試行 */
  kind: "finished" | "retry";
  session: LoggedSession;
  gate: Gate | null;
  /** 不合格なら null */
  grant: GrantOutcome | null;
}

function describeGrant(grant: GrantOutcome): string[] {
  switch (grant.status) {
    case "granted":
      return [`Role: ✅ <@&${grant.roleId}> given`];
    case "failed":
      return [
        `Role: ⚠️ <@&${grant.roleId}> not given. The member can try to get it again without retaking the quiz.`,
        // 2行目以降は受験者に見せる補足のため載せない
        `Reason: ${grant.reason.split("\n")[0]}`,
      ];
    case "pending":
      return ["Role: ⏳ not confirmed yet"];
  }
}

const END_REASONS = { timed_out: "⌛ Ran out of time", gave_up: "🏳️ Gave up" } as const;

export function attemptLogMessage({ kind, session, gate, grant }: AttemptEvent, at: Date): Message {
  const passed = session.status === "passed";
  const failed = grant?.status === "failed";
  const result = passed ? "✅ Passed" : "❌ Not passed";
  const title = kind === "finished" ? result : failed ? "⚠️ Role not given" : "✅ Role given after a retry";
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
      ...(grant ? describeGrant(grant) : []),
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

const role = (id: string | null) => (id ? `<@&${id}>` : "None");
const onOff = (value: boolean) => (value ? "On" : "Off");

export const describeGate = (gate: Gate): string[] => [`Role to grant: ${role(gate.roleId)}`];

export function describeGateChanges(before: Gate, after: Gate): string[] {
  const changed = (label: string, from: string, to: string) => (from === to ? [] : [`${label}: ${from} → ${to}`]);
  const countOf = (rules: GateRule[], rule: GateRule) => rules.find((other) => sameCategory(other, rule))?.count ?? 0;
  const rules = [...before.rules, ...after.rules.filter((rule) => !before.rules.some((other) => sameCategory(other, rule)))];
  const lines = [
    // 省略や記号の扱いで同じ表示になる変更も落とさないよう、元の値で比べる
    ...(before.title === after.title ? [] : [`Title: ${plain(before.title)} → ${plain(after.title)}`]),
    ...(before.description === after.description ? [] : ["Description: changed"]),
    ...changed("Role to grant", role(before.roleId), role(after.roleId)),
    ...changed("Required role", role(before.requiredRoleId), role(after.requiredRoleId)),
    ...changed("Pass condition", formatPass(before), formatPass(after)),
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
