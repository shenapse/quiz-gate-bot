import type { Gate } from "../db/schema";
import { diagnoseRoles, type KnownRoleSetup, type RoleIssue } from "../discord/role-diagnosis";
import { isStopped } from "./orphans";
import type { PanelGroup } from "./panels";
import { targetsOf } from "./roles";
import { totalQuestions } from "../quiz/rules";
import { isPassUnreachable } from "../quiz/scoring";
import { checkRules, isShort, type CategoryCount, type RuleCheck } from "../quiz/sampling";

/** 診断に使う、サーバーの現在の状態。取得できなかったものは null */
export interface DiagnosisInput {
  guildId: string;
  roles: KnownRoleSetup["roles"] | null;
  botRoleIds: string[] | null;
  questions: CategoryCount[] | null;
  panels: PanelGroup[] | null;
}

export interface PanelHealth {
  total: number;
  /** 古い内容かもしれず、まだ更新していないもの */
  waiting: number;
  updating: number;
  failed: number;
  failedChannels: string[];
  /** 権限不足で、投稿が残っているか確かめられなかったもの */
  denied: number;
  deniedChannels: string[];
}

export type FindingCode =
  | RoleIssue["code"]
  | "not_enough_questions"
  | "pass_threshold_unreachable"
  | "draft_with_panels"
  | "roles_unknown"
  | "bot_unknown"
  | "questions_unknown"
  | "panels_unknown"
  | "panels_failed"
  | "panels_waiting"
  | "panels_updating"
  | "panels_denied"
  | "deletion_scheduled"
  | "no_panels";

export interface Finding {
  /** problem: 受験、ロールの付与、不合格時の動作のどれかができない / unknown: 確認できなかった / attention: 動くが、確認したほうがよい */
  level: "problem" | "unknown" | "attention";
  code: FindingCode;
}

/** 一覧に並べる順 */
export const STATUSES = ["problem", "unknown", "attention", "draft", "paused", "ready"] as const;

export interface GateDiagnosis {
  gate: Gate;
  draft: boolean;
  /** 最も重い所見。所見がなければ、ゲートの受付の状態 */
  status: (typeof STATUSES)[number];
  findings: Finding[];
  roleIssues: RoleIssue[];
  rules: RuleCheck[] | null;
  panels: PanelHealth | null;
}

function checkPanels(groups: readonly PanelGroup[], hash: string): PanelHealth {
  const sum = (list: readonly PanelGroup[]) => list.reduce((total, group) => total + group.total, 0);
  const stale = groups.filter((group) => group.renderedHash !== hash);
  const inState = (state: PanelGroup["state"]) => stale.filter((group) => group.state === state);
  return {
    total: sum(groups),
    waiting: sum(inState("idle")),
    updating: sum(inState("updating")),
    failed: sum(inState("failed")),
    failedChannels: [...new Set(inState("failed").flatMap((group) => group.channelIds))],
    denied: groups.reduce((total, group) => total + group.denied, 0),
    deniedChannels: [...new Set(groups.flatMap((group) => group.deniedChannelIds))],
  };
}

/**
 * ゲートを受験でき、合格者がロールを受け取れ、不合格時の動作もできるかを、投稿時の確認と受験時の抽選と同じ規則で調べる。
 * 取得できなかった状態に関わる項目だけを不明とし、残りは判定する。
 * `panels` はこのゲートのもの、`panelHash` はパネルが最新の内容のときのハッシュ
 */
export function diagnose(gate: Gate, input: DiagnosisInput, panelHash: string): GateDiagnosis {
  const { guildId, roles, botRoleIds, questions } = input;
  const draft = gate.rules.length === 0;
  const roleIssues = roles ? diagnoseRoles({ guildId, roles, botRoleIds }, targetsOf(gate), gate.requiredRoleId, gate) : [];
  const rules = draft ? [] : questions && checkRules(questions, gate.rules);
  const panels = input.panels && checkPanels(input.panels, panelHash);

  const findings: Finding[] = [];
  const add = (condition: boolean, level: Finding["level"], code: FindingCode) => {
    if (condition) findings.push({ level, code });
  };
  for (const { code } of roleIssues) add(true, "problem", code);
  add(rules?.some(isShort) ?? false, "problem", "not_enough_questions");
  add(isPassUnreachable(totalQuestions(gate.rules), gate), "problem", "pass_threshold_unreachable");
  add(draft && (panels?.total ?? 0) > 0, "problem", "draft_with_panels");
  add(!roles, "unknown", "roles_unknown");
  add(Boolean(roles) && !botRoleIds, "unknown", "bot_unknown");
  add(!rules, "unknown", "questions_unknown");
  add(!panels, "unknown", "panels_unknown");
  add(gate.orphanedAt !== null, "attention", "deletion_scheduled");
  if (panels) {
    add(panels.failed > 0, "attention", "panels_failed");
    add(panels.waiting > 0, "attention", "panels_waiting");
    add(panels.updating > 0, "attention", "panels_updating");
    add(panels.denied > 0, "attention", "panels_denied");
    add(panels.total === 0 && !draft && !isStopped(gate), "attention", "no_panels");
  }

  // findings は重い順に並んでいる
  const status = findings[0]?.level ?? (draft ? "draft" : gate.pausedAt ? "paused" : "ready");
  return { gate, draft, status, findings, roleIssues, rules, panels };
}
