import { ButtonStyle, type APIInteractionResponseCallbackData } from "discord-api-types/v10";
import { categoryLabel } from "../quiz/category";
import { totalQuestions } from "../quiz/rules";
import { isShort, type RuleCheck } from "../quiz/sampling";
import { STATUSES, type DiagnosisInput, type FindingCode, type GateDiagnosis, type PanelHealth } from "../services/diagnosis";
import { deletionTime } from "../services/orphans";
import { adminId, paginate, roleLines, select, sourceLabel, unreachablePass } from "./admin-messages";
import { button, COLOR, escapeMarkdown, formatFailAction, infoEmbed, joinLines, plural, row, truncate } from "./messages";
import { diagnoseBot } from "./role-diagnosis";

type Message = APIInteractionResponseCallbackData;

const { Primary, Secondary } = ButtonStyle;
/** 1件に複数の所見があっても、説明の上限（4096文字）に収まる件数 */
const GATES_PER_PAGE = 10;
const MAX_CHANNELS_SHOWN = 5;

const STATUS: Record<GateDiagnosis["status"], { icon: string; summary: string }> = {
  problem: { icon: "❌", summary: "with problems" },
  unknown: { icon: "❓", summary: "not fully checked" },
  attention: { icon: "⚠️", summary: "to review" },
  draft: { icon: "📝", summary: "draft" },
  paused: { icon: "⏸", summary: "paused" },
  ready: { icon: "✅", summary: "ready" },
};

/** 一覧に示す短い説明 */
const LABEL: Record<FindingCode, string> = {
  role_missing: "Role to give out was deleted",
  role_not_assignable: "Role can't be given out",
  role_dangerous: "Role has admin or moderation permissions",
  remove_role_missing: "Role to remove was deleted",
  remove_role_not_removable: "Role can't be removed",
  remove_role_dangerous: "Role to remove has admin or moderation permissions",
  fail_role_missing: "Role to give on failure was deleted",
  fail_role_not_assignable: "Role to give on failure can't be given out",
  fail_role_dangerous: "Role to give on failure has admin or moderation permissions",
  bot_lacks_manage_roles: "Bot lacks Manage Roles",
  bot_lacks_kick_members: "Bot lacks Kick Members",
  bot_lacks_ban_members: "Bot lacks Ban Members",
  bot_role_too_low: "Bot's role is too low",
  required_role_missing: "Required role was deleted",
  not_enough_questions: "Not enough questions",
  pass_threshold_unreachable: "Pass condition can't be met",
  draft_with_panels: "Start panel posted without questions",
  roles_unknown: "Roles unknown",
  bot_unknown: "Bot's permissions unknown",
  questions_unknown: "Questions unknown",
  panels_unknown: "Start panels unknown",
  panels_failed: "Start panel update failed",
  panels_waiting: "Start panels need an update",
  panels_updating: "Start panels are being updated",
  no_panels: "No start panel on record",
  panels_denied: "Can't check if start panels still exist",
  deletion_scheduled: "Start panels deleted, gate will be deleted",
};

const CHECK_AGAIN = "Wait a moment, then press **Check again**.";
const ROLES_UNKNOWN = {
  problem: "The server's roles could not be read from Discord, so the roles to give out and remove, the required role and the bot's permissions are unknown.",
  fix: `${CHECK_AGAIN} If this keeps happening, check that the bot is still in this server.`,
};
const BOT_UNKNOWN = {
  problem: "The bot's own roles could not be read from Discord, so its permissions and role position are unknown.",
  fix: ROLES_UNKNOWN.fix,
};

const stateOf = ({ gate, draft }: GateDiagnosis) => [...(draft ? ["Draft"] : []), ...(gate.pausedAt ? ["Paused"] : [])];

const formatFinding = (icon: string, { problem, fix }: { problem: string; fix: string }) => `${icon} ${problem}\n→ ${fix}`;

export interface DiagnosticsView {
  diagnoses: GateDiagnosis[];
  input: DiagnosisInput;
  /** 削除済みのゲートの、ボタンを無効にできていないパネルの数 */
  oldPanels: number;
  checkedAt: Date;
}

const checkedLine = (at: Date) =>
  `Checked <t:${Math.floor(at.getTime() / 1000)}:T>. Nothing was changed, posted or given out.`;

/** すべてのゲートの診断。問題のあるものから並べる。 */
export function diagnosticsScreen({ diagnoses, input, oldPanels, checkedAt }: DiagnosticsView, requested: number): Message {
  const { guildId, roles, botRoleIds } = input;
  const botIssue = roles && diagnoseBot({ guildId, roles, botRoleIds });
  const sorted = STATUSES.flatMap((status) => diagnoses.filter((d) => d.status === status));
  const { items, pager, page } = paginate(sorted, requested, adminId.diagnostics, GATES_PER_PAGE);
  const counts = STATUSES.flatMap((status) => {
    const total = diagnoses.filter((d) => d.status === status).length;
    return total ? [`${STATUS[status].icon} ${total} ${STATUS[status].summary}`] : [];
  });

  const lines = [
    checkedLine(checkedAt),
    ...(!roles ? [formatFinding("❓", ROLES_UNKNOWN)] : !botRoleIds ? [formatFinding("❓", BOT_UNKNOWN)] : []),
    ...(botIssue ? [formatFinding("❌", botIssue)] : []),
    ...(oldPanels
      ? [formatFinding("⚠️", { problem: `${plural(oldPanels, "start panel")} of deleted gates may still have an active button.`, fix: "Press **Turn off old panels** under **Manage gates**." })]
      : []),
    "",
    ...(diagnoses.length ? [`**${plural(diagnoses.length, "gate")}:** ${counts.join(" • ")}`, ""] : ["There are no gates yet."]),
    ...items.map((d) => {
      const state = stateOf(d).join(", ");
      const labels = truncate(d.findings.map(({ code }) => LABEL[code]).join("; "), 150);
      return `${STATUS[d.status].icon} **${escapeMarkdown(truncate(d.gate.title, 60))}**${state && ` (${state})`}${labels && ` — ${labels}`}`;
    }),
    ...(items.length ? ["\nSelect a gate to see the details and how to fix each problem."] : []),
  ];
  const [worst] = sorted;
  return {
    embeds: [
      {
        title: "Gate diagnostics",
        description: joinLines(lines),
        color: botIssue || worst?.status === "problem" ? COLOR.failure : COLOR.info,
      },
    ],
    components: [
      ...(items.length
        ? [
            select(
              adminId.openDiagnosis(page),
              "See the details of a gate",
              items.map((d) => ({
                label: truncate(d.gate.title, 100),
                value: d.gate.id,
                description: truncate(
                  [`${STATUS[d.status].icon} ${d.findings[0] ? LABEL[d.findings[0].code] : "No problems found"}`, ...stateOf(d)].join(" • "),
                  100,
                ),
              })),
            ),
          ]
        : []),
      ...pager,
      row(button(adminId.diagnostics(page), "Check again", Primary), button(adminId.gates(), "Manage gates", Secondary)),
    ],
  };
}

function formatRule(check: RuleCheck): string {
  const { rule, matching, available } = check;
  const used = matching - available;
  const name = `${escapeMarkdown(truncate(categoryLabel(rule.category), 60))} (${sourceLabel(rule.source)})`;
  return [
    `${isShort(check) ? "❌" : "✅"} ${name}: needs ${rule.count}, ${available} available`,
    ...(used ? [` (${matching} in total, ${used} used by its subcategories in this gate)`] : []),
    ...(isShort(check) ? [` — **${rule.count - available} short**`] : []),
  ].join("");
}

function questionFix(rules: readonly RuleCheck[]): string {
  const own = rules.some((check) => isShort(check) && check.rule.source === "guild");
  return `Under **Questions**, lower the number for each category marked ❌ below, or remove it.${
    own ? " For \"This server\" categories, you can also add or enable questions with **Upload quiz pack**." : ""
  }`;
}

function formatPanels({ total, waiting, updating, failed }: PanelHealth): string {
  if (total === 0) return "None on record";
  const parts = [
    ...(failed ? [`${failed} failed to update`] : []),
    ...(waiting ? [`${waiting} waiting for an update`] : []),
    ...(updating ? [`${updating} being updated`] : []),
  ];
  return `${total} on record (${parts.join(", ") || "all up to date"})`;
}

function listChannels(ids: string[]): string {
  const shown = ids.slice(0, MAX_CHANNELS_SHOWN).map((id) => `<#${id}>`);
  const rest = ids.length - shown.length;
  return `${shown.join(", ")}${rest > 0 ? ` and ${plural(rest, "more channel")}` : ""}`;
}

/** 所見の説明と直し方。ロールの問題は、投稿時の確認と同じ文面を使う。 */
function explain({ gate, roleIssues, rules, panels }: GateDiagnosis, code: FindingCode): { problem: string; fix: string } {
  const issue = roleIssues.find((role) => role.code === code);
  if (issue) return issue;
  const old = "They may show old details, but the current settings already apply.";
  switch (code) {
    case "not_enough_questions":
      return { problem: "There are not enough questions, so nobody can start a new attempt.", fix: questionFix(rules!) };
    case "pass_threshold_unreachable":
      return unreachablePass(gate)!;
    case "draft_with_panels":
      return { problem: `${plural(panels!.total, "start panel")} posted, but no questions are set, so nobody can start the quiz.`, fix: "Set up **Questions**." };
    case "roles_unknown":
      return ROLES_UNKNOWN;
    case "bot_unknown":
      return BOT_UNKNOWN;
    case "questions_unknown":
      return { problem: "The number of available questions could not be read.", fix: CHECK_AGAIN };
    case "panels_unknown":
      return { problem: "The start panel records could not be read.", fix: CHECK_AGAIN };
    case "panels_failed":
      return {
        problem: `The last update of ${plural(panels!.failed, "start panel")} failed in ${listChannels(panels!.failedChannels)}. ${old}`,
        fix: "Check that the bot can view the channel and read its message history, then press **Update start panels** on the gate's screen.",
      };
    case "panels_waiting":
      return { problem: `${plural(panels!.waiting, "start panel")} still to update. ${old}`, fix: "Press **Update start panels** on the gate's screen." };
    case "panels_updating":
      return { problem: `${plural(panels!.updating, "start panel")} being updated right now.`, fix: "Wait a minute, then press **Check again**." };
    case "panels_denied":
      return {
        problem: `The bot could not check whether ${plural(panels!.denied, "start panel")} still exist${panels!.denied === 1 ? "s" : ""} in ${listChannels(panels!.deniedChannels)}. They are treated as still in use, so this gate is not cleaned up automatically.`,
        fix: "Give the bot the View Channel and Read Message History permissions there. This is checked again within about a day.",
      };
    case "deletion_scheduled": {
      const deletesAt = Math.floor(deletionTime(gate)!.getTime() / 1000);
      return {
        problem: `Every start panel on record was deleted, so new attempts are stopped. This gate will be deleted <t:${deletesAt}:F> (<t:${deletesAt}:R>).`,
        fix: "To keep it, use **Post start panel**, **Cancel deletion** or **Keep gate** on the gate's screen.",
      };
    }
    default:
      return {
        problem: "No start panel is on record, so members may have no way to start the quiz.",
        fix: "Use **Post start panel** on the gate's screen. A panel posted by an older version of the bot is recorded when someone presses **Start quiz** on it.",
      };
  }
}

/** 1つのゲートの診断。所見ごとに直し方を示す。 */
export function diagnosisScreen(diagnosis: GateDiagnosis, checkedAt: Date, page: number): Message {
  const { gate, draft, status, findings, rules, panels } = diagnosis;
  const lines = [
    checkedLine(checkedAt),
    "",
    ...(draft ? ["📝 **Draft.** No questions are set yet, so it can't be started. Set up **Questions** when you are ready to publish it."] : []),
    ...(gate.pausedAt ? ["⏸ **Paused.** New attempts can't be started until you press **Resume** on the gate's screen."] : []),
    ...(findings.length
      ? findings.map(({ level, code }) => formatFinding(STATUS[level].icon, explain(diagnosis, code)))
      : ["✅ No problems found."]),
    "",
    ...roleLines(gate),
    `Required role: ${gate.requiredRoleId ? `<@&${gate.requiredRoleId}>` : "None"}`,
    `On failure: ${formatFailAction(gate)}`,
    `Start panels: ${panels ? formatPanels(panels) : "Unknown"}`,
    ...(gate.keepWithoutPanels ? ["Automatic cleanup: Off (this gate is kept)"] : []),
    `Questions: ${draft ? "Not set" : `${totalQuestions(gate.rules)} in total${rules ? "" : " (availability unknown)"}`}`,
    // 長くて省略されるときも、足りないカテゴリが残るようにする
    ...[...(rules ?? [])].sort((a, b) => Number(isShort(b)) - Number(isShort(a))).map(formatRule),
  ];
  const message = infoEmbed(`Diagnosis: ${truncate(gate.title, 100)}`, joinLines(lines));
  if (status === "problem") message.embeds![0]!.color = COLOR.failure;
  return {
    ...message,
    components: [
      row(
        button(adminId.diagnose(gate.id, page), "Check again", Primary),
        button(adminId.gate(gate.id), "Open gate", Secondary),
        button(adminId.diagnostics(page), "All gates", Secondary),
      ),
    ],
  };
}
