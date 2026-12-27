import {
  ButtonStyle,
  ChannelType,
  ComponentType,
  InteractionResponseType,
  SelectMenuDefaultValueType,
  TextInputStyle,
  type APIActionRowComponent,
  type APIComponentInMessageActionRow,
  type APIInteractionResponseCallbackData,
  type APIModalInteractionResponse,
  type APISelectMenuOption,
} from "discord-api-types/v10";
import type { Gate } from "../db/schema";
import { categoryLabel } from "../quiz/category";
import type { GateImpact } from "../quiz/impact";
import { MAX_QUESTIONS_PER_SESSION, totalQuestions, type CategoryRef, type GateRule, type QuizSource } from "../quiz/rules";
import { isPassUnreachable } from "../quiz/scoring";
import type { CategorySummary, GuildPack, PackSummary } from "../services/packs";
import { deletionTime, ORPHAN_DAYS } from "../services/orphans";
import type { PanelCounts } from "../services/panels";
import { failRolesOf, MAX_FAIL_ROLES, MAX_GRANT_ROLES, MAX_REMOVE_ROLES, targetsOf } from "../services/roles";
import type { LogSettings } from "../services/settings";
import {
  button,
  formatDuration,
  formatFailAction,
  formatPass,
  formatRoles,
  formatTimeLimit,
  infoEmbed,
  joinLines,
  plural,
  row,
  truncate,
} from "./messages";

type Message = APIInteractionResponseCallbackData;
type Row = APIActionRowComponent<APIComponentInMessageActionRow>;

const PAGE_SIZE = 25;
const COUNT_PRESETS = [1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50];
const THRESHOLD_PRESETS = [90, 80, 70, 60, 50];
const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const COOLDOWN_PRESETS = [0, MINUTE, 5 * MINUTE, 10 * MINUTE, 30 * MINUTE, HOUR, 6 * HOUR, 12 * HOUR, DAY, 3 * DAY, 7 * DAY];

/** 選べる制限時間。0 は制限なし */
export const TIME_LIMIT_PRESETS = [0, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR];

/** カテゴリ選択の対象がゲートではなく試し解きであることを表す */
export const PRACTICE = "practice";

/** 選べる不合格時の動作 */
export const FAIL_ACTIONS = [
  { value: "none", label: "Nothing" },
  { value: "role", label: "Give role(s)" },
  { value: "kick", label: "Kick from server" },
  { value: "ban", label: "Ban from server" },
] as const satisfies { value: Gate["failAction"]; label: string }[];

/** 合格条件の画面でまとめて切り替えるオプション */
export const GATE_FLAGS = [
  { key: "shuffleQuestions", label: "Shuffle question order" },
  { key: "shuffleChoices", label: "Shuffle choice order" },
  { key: "showExplanations", label: "Show answers and explanations at the end" },
] as const satisfies { key: keyof Gate; label: string }[];

/** 合格条件の数値をフォームで入力するときの範囲と文言 */
export const PASS_INPUTS = {
  percentage: { max: 100, title: "Pass by percentage", label: "Percentage of correct answers needed" },
  count: { max: MAX_QUESTIONS_PER_SESSION, title: "Pass by number", label: "Number of correct answers needed" },
} as const;
export type PassInput = keyof typeof PASS_INPUTS;

export const field = { title: "title", description: "description", role: "role", remove: "remove", file: "file", threshold: "threshold" } as const;

/** 操作の流れ。custom_id の先頭で区別し、作成中（setup）は、設定を変えても作成中の画面に戻る */
export type Flow = "admin" | "setup";

/** 作成中の画面のうち、フォーム（Title & roles）を除くもの */
export const SETUP_STEPS = ["rules", "conditions", "review"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

/** 通常の管理画面と作成中の画面の両方で使う操作 */
const gateIds = (flow: Flow) => ({
  /** `target` はゲートの id か PRACTICE */
  rules: (target: string, page = 0) => `${flow}:rules:${target}:${page}`,
  category: (target: string) => `${flow}:category:${target}`,
  count: (target: string, key: string) => `${flow}:count:${target}:${key}`,
  conditions: (id: string) => `${flow}:conditions:${id}`,
  /** 合格条件の画面 */
  passScreen: (id: string) => `${flow}:pass-screen:${id}`,
  /** 全問正解か正答率を選ぶ。旧バージョンの設定の画面にも残っている */
  pass: (id: string) => `${flow}:pass:${id}`,
  passCount: (id: string) => `${flow}:pass-count:${id}`,
  /** 合格条件の数値を入力するフォーム */
  enterPass: (id: string, type: PassInput) => `${flow}:enter-${type}:${id}`,
  /** フォームの送信。saveEdit と同じく、開いたときの revision を含める */
  saveEnteredPass: ({ id, revision }: Gate, type: PassInput) => `${flow}:enter-${type}:${id}:${revision}`,
  cooldown: (id: string) => `${flow}:cooldown:${id}`,
  /** 制限時間の画面 */
  timeLimit: (id: string) => `${flow}:time-limit:${id}`,
  setTimeLimit: (id: string) => `${flow}:set-time-limit:${id}`,
  /** 不合格時の動作の画面 */
  failScreen: (id: string) => `${flow}:fail-screen:${id}`,
  failAction: (id: string) => `${flow}:fail-action:${id}`,
  failRoles: (id: string) => `${flow}:fail-roles:${id}`,
  flags: (id: string) => `${flow}:flags:${id}`,
  required: (id: string) => `${flow}:required:${id}`,
  post: (id: string) => `${flow}:post:${id}`,
  channel: (id: string) => `${flow}:channel:${id}`,
  preview: (id: string) => `${flow}:preview:${id}`,
});

export const adminId = {
  ...gateIds("admin"),
  gates: (page = 0) => `admin:gates:${page}`,
  openGate: "admin:open",
  newGate: "admin:new",
  import: "admin:import",
  packs: "admin:packs",
  packsPage: (page: number) => `admin:packs:${page}`,
  openPack: "admin:open-pack",
  pack: (id: string) => `admin:pack:${id}`,
  download: (id: string) => `admin:download:${id}`,
  deletePack: (id: string) => `admin:delete-pack:${id}`,
  /** パックの更新または削除を確定する。id は確認の id */
  confirmPack: (id: string) => `admin:confirm-pack:${id}`,
  cancelPack: (id: string) => `admin:cancel-pack:${id}`,
  categories: "admin:categories",
  logs: "admin:logs",
  alertRole: "admin:alert-role",
  gate: (id: string) => `admin:gate:${id}`,
  edit: (id: string) => `admin:edit:${id}`,
  /** フォームの送信。開いた後の変更を古い内容で上書きしないよう、開いたときの revision を含める */
  saveEdit: ({ id, revision }: Gate) => `admin:edit:${id}:${revision}`,
  pause: (id: string) => `admin:pause:${id}`,
  resume: (id: string) => `admin:resume:${id}`,
  /** 自動削除の予約を取り消す */
  cancelCleanup: (id: string) => `admin:cancel-cleanup:${id}`,
  /** 自動で停止・削除しないよう指定する */
  keep: (id: string) => `admin:keep:${id}`,
  /** 自動の停止と削除の対象に戻す */
  allowCleanup: (id: string) => `admin:allow-cleanup:${id}`,
  /** 古い内容の開始パネルを更新する */
  sync: (id: string) => `admin:sync:${id}`,
  /** 削除済みのゲートの開始パネルのボタンを無効にする */
  closeOld: "admin:close-old",
  /** ゲートの受験統計 */
  attempts: (id: string) => `admin:attempts:${id}`,
  chooseMember: (id: string) => `admin:choose-member:${id}`,
  member: (id: string, userId: string, page = 0) => `admin:member:${id}:${userId}:${page}`,
  /** 待機の解除。対象の不合格を id で指定し、その後の不合格の待機を古い画面から解除できないようにする */
  clearCooldown: (id: string, sessionId: string) => `admin:clear:${id}:${sessionId}`,
  confirmClearCooldown: (id: string, sessionId: string) => `admin:confirm-clear:${id}:${sessionId}`,
  /** すべてのゲートの診断 */
  diagnostics: (page = 0) => `admin:diagnostics:${page}`,
  /** 一覧から選んだゲートの診断。`page` は一覧に戻るときのページ */
  openDiagnosis: (page: number) => `admin:open-diagnosis:${page}`,
  diagnose: (id: string, page = 0) => `admin:diagnose:${id}:${page}`,
  delete: (id: string) => `admin:delete:${id}`,
  confirmDelete: (id: string) => `admin:confirm-delete:${id}`,
};

/** ゲートの作成中の操作 */
export const setupId = {
  ...gateIds("setup"),
  /** `step` は、保存した後に戻る画面 */
  edit: (id: string, step: SetupStep) => `setup:edit:${id}:${step}`,
  saveEdit: ({ id, revision }: Gate, step: SetupStep) => `setup:edit:${id}:${revision}:${step}`,
  review: (id: string) => `setup:review:${id}`,
};

const idsOf = (flow: Flow) => (flow === "setup" ? setupId : adminId);

// ---- 部品 ------------------------------------------------------------------

const { Primary, Secondary, Success, Danger } = ButtonStyle;

export const select = (
  customId: string,
  placeholder: string,
  options: APISelectMenuOption[],
  range: { min_values?: number; max_values?: number } = {},
): Row => row({ type: ComponentType.StringSelect, custom_id: customId, placeholder, options, ...range });

export function paginate<T>(items: readonly T[], requested: number, toId: (page: number) => string, size = PAGE_SIZE) {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const page = Math.min(Math.max(requested || 0, 0), pages - 1);
  const pager: Row[] =
    pages === 1
      ? []
      : [
          row(
            button(toId(page - 1), "Previous", Secondary, page === 0),
            button(toId(page + 1), `Next (${page + 1}/${pages})`, Secondary, page === pages - 1),
          ),
        ];
  return { items: items.slice(page * size, (page + 1) * size), pager, page };
}

export const sourceLabel = (source: QuizSource) => (source === "builtin" ? "Built-in" : "This server");

const formatRule = (rule: GateRule) => `${categoryLabel(rule.category)} (${sourceLabel(rule.source)}): ${plural(rule.count, "question")}`;

/** 候補にない現在の値（旧バージョンで設定したものなど）も選択肢に残す */
const withCurrent = (presets: number[], current: number | undefined) =>
  current === undefined || presets.includes(current) ? presets : [...presets, current].sort((a, b) => a - b);

/** 合格者のロールの変更の説明 */
export function roleLines(gate: Gate): string[] {
  const { grant, remove } = targetsOf(gate);
  return [
    `${grant.length === 1 ? "Role" : "Roles"} to grant: ${formatRoles(grant)}`,
    ...(remove.length ? [`Roles to remove after passing: ${formatRoles(remove)}`] : []),
  ];
}

// ---- 画面 ------------------------------------------------------------------

/** チャンネルに常設する管理パネル */
export const adminPanel = (): Message => ({
  ...infoEmbed(
    "🛠 Quiz Gate admin",
    "A **gate** is a quiz that gives a role to members who pass it. Its questions come from **quiz packs**.\n\nUse the buttons below. You need the Manage Server permission, and only you can see the screens you open. For gates that give out or remove a role with admin permissions, or that kick or ban members, you need those permissions too.",
  ),
  components: [
    row(
      button(adminId.gates(), "Manage gates", Primary),
      button(adminId.newGate, "Create gate", Success),
      button(adminId.import, "Upload quiz pack", Secondary),
      button(adminId.packs, "Quiz packs", Secondary),
      button(adminId.rules(PRACTICE), "Try a category", Secondary),
    ),
    row(button(adminId.logs, "Logs", Secondary), button(adminId.diagnostics(), "Diagnose gates", Secondary)),
  ],
});

/** `oldPanels` は、削除済みのゲートの開始パネルのうち、ボタンを無効にできていないものの数 */
export function gateListScreen(gates: Gate[], oldPanels: number, page = 0): Message {
  const notice = oldPanels
    ? `\n\n⚠️ ${plural(oldPanels, "start panel")} of deleted gates still ${oldPanels === 1 ? "has a" : "have an"} active button. Nobody can start a quiz from ${oldPanels === 1 ? "it" : "them"}.`
    : "";
  if (gates.length === 0) {
    return {
      ...infoEmbed("Gates", `There are no gates yet.${notice}`),
      components: [
        row(button(adminId.newGate, "Create gate", Success)),
        ...(oldPanels ? [row(button(adminId.closeOld, "Turn off old panels", Secondary))] : []),
      ],
    };
  }
  const { items, pager } = paginate(gates, page, adminId.gates);
  return {
    ...infoEmbed("Gates", `Choose a gate to manage (${gates.length} total).${notice}`),
    components: [
      select(
        adminId.openGate,
        "Select a gate",
        items.map((gate) => ({
          label: truncate(gate.title, 100),
          value: gate.id,
          description: gate.rules.length ? `${gate.pausedAt ? "Paused • " : gate.orphanedAt ? "Deletion scheduled • " : ""}${plural(totalQuestions(gate.rules), "question")} • ${formatPass(gate)}` : "Draft (no questions set)",
        })),
      ),
      ...pager,
      // 診断のボタンがない古い管理パネルからも、この画面から診断できるようにする
      row(
        button(adminId.diagnostics(), "Diagnose gates", Secondary),
        ...(oldPanels ? [button(adminId.closeOld, "Turn off old panels", Secondary)] : []),
      ),
    ],
  };
}

const timestamp = (date: Date, style: string) => `<t:${Math.floor(date.getTime() / 1000)}:${style}>`;

/** 自動削除の予定と、取り消し方の説明。予約がなければ空 */
function deletionNotice(gate: Gate): string {
  const deletesAt = deletionTime(gate);
  if (!deletesAt) return "";
  return `🗑 **Will be deleted ${timestamp(deletesAt, "F")}** (${timestamp(deletesAt, "R")}). Every start panel on record was deleted, so new attempts are stopped. The bot checks once more before deleting it. To keep the gate, use **Post start panel**, **Cancel deletion** or **Keep gate**.`;
}

const ruleLines = (gate: Gate): string[] => gate.rules.map((rule) => `• ${truncate(formatRule(rule), 100)}`);

/** 誰も合格できない設定の説明と直し方。問題がなければ null */
export function unreachablePass(gate: Gate): { problem: string; fix: string } | null {
  const total = totalQuestions(gate.rules);
  if (!isPassUnreachable(total, gate)) return null;
  return {
    problem: `Nobody can pass: ${plural(gate.passThreshold, "correct answer")} needed, but the quiz has only ${plural(total, "question")}.`,
    fix: "Lower the number under **Quiz settings** → **Pass condition**, or add questions under **Questions**.",
  };
}

function unreachableNotice(gate: Gate): string[] {
  const issue = unreachablePass(gate);
  return issue ? [`\n⚠️ ${issue.problem}\n${issue.fix}`] : [];
}

/** ロールと受験の設定の一覧 */
function settingLines(gate: Gate): string[] {
  const enabledFlags = GATE_FLAGS.filter(({ key }) => gate[key]).map(({ label }) => label);
  return [
    ...roleLines(gate),
    `Required role: ${gate.requiredRoleId ? `<@&${gate.requiredRoleId}>` : "None"}`,
    `Pass condition: ${formatPass(gate)}`,
    `On failure: ${formatFailAction(gate)}`,
    `Retry cooldown: ${formatDuration(gate.cooldownSeconds)}`,
    `Time limit: ${formatTimeLimit(gate)}`,
    `Options: ${enabledFlags.join(", ") || "None"}`,
  ];
}

/** 出題内容の一覧と、公開や受験ができない問題の説明 */
const questionLines = (gate: Gate, warning: string | null): string[] => [
  `Questions: ${gate.rules.length === 0 ? "Not set" : `${totalQuestions(gate.rules)} in total`}`,
  ...ruleLines(gate),
  ...(gate.rules.length === 0 ? ["\n📝 This is a draft. Set up **Questions** to publish it."] : []),
  ...(warning ? [`\n⚠️ ${warning}\nThis quiz cannot be started until you add questions or revise the question settings.`] : []),
  ...unreachableNotice(gate),
];

/** `unrecorded` は、投稿したかもしれないのに記録できていないパネルがあるか */
export function gateScreen(gate: Gate, warning: string | null, panels: PanelCounts & { unrecorded: boolean }): Message {
  const draft = gate.rules.length === 0;
  // 作成の途中で閉じたゲートと、まだ投稿していないゲートは、作成の続きに戻れるようにする
  const unfinished = draft || (panels.total === 0 && !panels.unrecorded && !gate.orphanedAt);
  const description = [
    ...(gate.pausedAt
      ? ["⏸ **Paused.** New attempts can't be started. Members can still finish attempts they already started and get roles they earned.\n"]
      : []),
    ...(gate.orphanedAt ? [`${deletionNotice(gate)}\n`] : []),
    ...settingLines(gate),
    `Start panels: ${panels.total}${panels.stale ? ` (⚠️ ${panels.stale} may show old details)` : ""}`,
    `Automatic cleanup: ${
      gate.keepWithoutPanels
        ? "Off (this gate is kept)"
        : panels.unrecorded
          ? "Off (a posted start panel could not be recorded, so it may still be in use)"
          : `On (deleted ${ORPHAN_DAYS} days after all its start panels are deleted)`
    }`,
    ...questionLines(gate, warning),
  ];
  return {
    ...infoEmbed(gate.title, joinLines(description)),
    components: [
      row(
        button(adminId.edit(gate.id), "Title & roles", Secondary),
        button(adminId.rules(gate.id), "Questions", draft ? Primary : Secondary),
        button(adminId.conditions(gate.id), "Quiz settings", Secondary),
        button(adminId.attempts(gate.id), "Attempts", Secondary),
        ...(panels.stale ? [button(adminId.sync(gate.id), "Update start panels", Secondary)] : []),
      ),
      row(
        button(adminId.post(gate.id), "Post start panel", draft ? Secondary : Primary, draft),
        button(adminId.preview(gate.id), "Preview", Secondary, draft),
        gate.pausedAt
          ? button(adminId.resume(gate.id), "Resume", Success)
          : button(adminId.pause(gate.id), "Pause", Secondary, draft),
        button(adminId.delete(gate.id), "Delete", Danger),
        button(adminId.gates(), "Back to list", Secondary),
      ),
      row(
        button(adminId.diagnose(gate.id), "Diagnose", Secondary),
        ...(unfinished ? [button(setupId.review(gate.id), "Continue setup", draft ? Success : Secondary)] : []),
        ...(gate.orphanedAt ? [button(adminId.cancelCleanup(gate.id), "Cancel deletion", Success)] : []),
        ...(gate.keepWithoutPanels ? [] : [button(adminId.keep(gate.id), "Keep gate", Secondary)]),
        ...(gate.keepWithoutPanels || panels.unrecorded ? [button(adminId.allowCleanup(gate.id), "Turn on automatic cleanup", Secondary)] : []),
      ),
    ],
  };
}

/** 作成中の画面の見出し */
const stepTitle = (step: number, name: string, gate: Gate) => `Step ${step} of 4 · ${name}: ${truncate(gate.title, 100)}`;

/** 作成の最後に、入力した内容をすべて確認する画面。`warning` は gateScreen と同じ */
export function reviewScreen(gate: Gate, warning: string | null): Message {
  const { embeds = [] } = infoEmbed(
    stepTitle(4, "Review & post", gate),
    joinLines([
      "Check everything below. To change something, use the first row of buttons. **Finish** keeps the gate without posting it, so you can post it later under **Manage gates**.\n",
      `Title: ${gate.title}`,
      ...settingLines(gate),
      ...questionLines(gate, warning),
    ]),
  );
  return {
    // 説明は長いことがあるため、ほかの内容が省略されないよう分ける
    embeds: [...embeds, ...(infoEmbed("Description", gate.description ?? "None").embeds ?? [])],
    components: [
      row(
        button(setupId.edit(gate.id, "review"), "Title & roles", Secondary),
        button(setupId.rules(gate.id), "Questions", Secondary),
        button(setupId.conditions(gate.id), "Quiz settings", Secondary),
      ),
      row(
        button(setupId.post(gate.id), "Post start panel", Primary, gate.rules.length === 0),
        button(setupId.preview(gate.id), "Preview", Secondary, gate.rules.length === 0),
        button(adminId.gate(gate.id), "Finish", Success),
      ),
    ],
  };
}

const backToGate = (gate: Gate) => row(button(adminId.gate(gate.id), "Back", Secondary));

export interface CategoryOption extends CategorySummary {
  key: string;
  /** ゲートに設定済みの問題数 */
  selected?: number;
}

/** 出題するカテゴリを選ぶ画面。`gate` が null なら試し解き用。 */
export function categoryScreen(gate: Gate | null, categories: CategoryOption[], page = 0, flow: Flow = "admin"): Message {
  const target = gate?.id ?? PRACTICE;
  const ids = idsOf(flow);
  const setup = flow === "setup";
  const back = !gate
    ? []
    : setup
      ? [
          row(
            button(setupId.edit(gate.id, "rules"), "Back: Title & roles", Secondary),
            button(setupId.conditions(gate.id), "Next: Quiz settings", Primary, gate.rules.length === 0),
            button(adminId.gate(gate.id), "Finish later", Secondary),
          ),
        ]
      : [backToGate(gate)];
  if (categories.length === 0) {
    return {
      ...infoEmbed("Categories", "No questions are available. Add some with **Upload quiz pack** on the admin panel."),
      components: back,
    };
  }
  const { items, pager } = paginate(categories, page, (p) => ids.rules(target, p));
  const description = gate
    ? [
        "Choose a category to set or change its number of questions. A parent category includes its subcategories.",
        setup
          ? "Repeat this to use more categories. Everything you choose is saved right away."
          : "Changes make anyone partway through the quiz start over. Posted start panels are updated automatically.",
        "",
        ...(setup ? [...roleLines(gate), ""] : []),
        `**Current questions: ${totalQuestions(gate.rules)} / ${MAX_QUESTIONS_PER_SESSION}**`,
        ...(gate.rules.length ? ruleLines(gate) : ["Not set"]),
        ...unreachableNotice(gate),
      ]
    : ["Choose a category to try. This does not affect roles or cooldowns."];
  const title = !gate ? "Try a category" : setup ? stepTitle(2, "Questions", gate) : `Questions: ${truncate(gate.title, 100)}`;
  return {
    ...infoEmbed(title, joinLines(description)),
    components: [
      select(
        ids.category(target),
        "Select a category",
        items.map((c) => ({
          label: truncate(`${c.selected ? "✅ " : ""}${categoryLabel(c.category)}`, 100),
          value: c.key,
          description: truncate(
            [
              sourceLabel(c.source),
              `${c.questionCount} available`,
              ...(c.selected ? [`${c.selected} selected`] : []),
              ...c.difficulties,
            ].join(" • "),
            100,
          ),
        })),
      ),
      ...pager,
      ...back,
    ],
  };
}

export function countScreen(gate: Gate | null, category: CategoryOption, flow: Flow = "admin"): Message {
  const ids = idsOf(flow);
  const target = gate?.id ?? PRACTICE;
  const { selected, questionCount } = category;
  const free = MAX_QUESTIONS_PER_SESSION - (gate ? totalQuestions(gate.rules) : 0) + (selected ?? 0);
  const max = Math.min(questionCount, free);
  const counts = withCurrent(
    COUNT_PRESETS.filter((n) => n <= max),
    max > 0 ? max : undefined,
  );
  const options: APISelectMenuOption[] = withCurrent(counts, selected).map((n) => ({
    label: n === questionCount ? `${plural(n, "question")} (all)` : plural(n, "question"),
    value: String(n),
    default: n === selected,
  }));
  if (selected) options.push({ label: "Remove from gate", value: "0" });

  const lines = [`Source: ${sourceLabel(category.source)}`, `Questions available: ${questionCount}`];
  if (options.length === 0) lines.push(`\nYou have reached the limit of ${MAX_QUESTIONS_PER_SESSION} questions in total, so no more can be added.`);
  return {
    ...infoEmbed(truncate(categoryLabel(category.category), 256), lines.join("\n")),
    components: [
      ...(options.length ? [select(ids.count(target, category.key), "Select the number of questions", options)] : []),
      row(button(ids.rules(target), "Back to categories", Secondary)),
    ],
  };
}

export function conditionsScreen(gate: Gate, flow: Flow = "admin"): Message {
  const ids = idsOf(flow);
  const setup = flow === "setup";
  // 1つのメッセージに置けるのは5行までのため、合格条件、制限時間、不合格時の動作は別の画面で選ぶ
  const pass = button(ids.passScreen(gate.id), `Pass condition: ${formatPass(gate)}`, Secondary);
  const others = [
    button(ids.timeLimit(gate.id), `Time limit: ${formatTimeLimit(gate)}`, Secondary),
    button(ids.failScreen(gate.id), `On failure: ${formatFailAction(gate, true)}`, Secondary),
  ];
  return {
    ...infoEmbed(
      setup ? stepTitle(3, "Quiz settings", gate) : `Quiz settings: ${truncate(gate.title, 100)}`,
      "The last menu sets a role that members must have to take the quiz. Clear it to let everyone take it.\n\nChanges are saved as soon as you choose, and anyone partway through the quiz will have to start over. Posted start panels are updated automatically.",
    ),
    components: [
      setup ? row(pass, ...others) : row(pass),
      select(
        ids.cooldown(gate.id),
        "Retry cooldown",
        withCurrent(COOLDOWN_PRESETS, gate.cooldownSeconds).map((n) => ({
          label: `Retry cooldown: ${formatDuration(n)}`,
          value: String(n),
          default: n === gate.cooldownSeconds,
        })),
      ),
      select(
        ids.flags(gate.id),
        "Options (none)",
        GATE_FLAGS.map(({ key, label }) => ({ label, value: key, default: gate[key] })),
        { min_values: 0, max_values: GATE_FLAGS.length },
      ),
      row({
        type: ComponentType.RoleSelect,
        custom_id: ids.required(gate.id),
        placeholder: "Role required to take the quiz (none)",
        min_values: 0,
        ...(gate.requiredRoleId && { default_values: [{ id: gate.requiredRoleId, type: SelectMenuDefaultValueType.Role }] }),
      }),
      setup
        ? row(
            button(setupId.rules(gate.id), "Back: Questions", Secondary),
            button(setupId.edit(gate.id, "conditions"), "Title & roles", Secondary),
            button(setupId.review(gate.id), "Next: Review", Primary),
          )
        : row(...others, button(adminId.gate(gate.id), "Back", Secondary)),
    ],
  };
}

export function failActionScreen(gate: Gate, flow: Flow = "admin"): Message {
  const ids = idsOf(flow);
  return {
    ...infoEmbed(
      `On failure: ${truncate(gate.title, 100)}`,
      [
        `**Current: ${formatFailAction(gate)}**`,
        "",
        `Choose what happens to members who don't pass. To give roles, choose up to ${MAX_FAIL_ROLES} in the second menu. Clear it to give none.`,
        "",
        "This happens once for each attempt that is not passed, including giving up. Running out of time counts only if the member comes back before the bot records it, which it does about once an hour. Previews and for-fun quizzes never lead to it.",
        "",
        "🔒 Only administrators can choose **Kick** or **Ban**, or change to something else from them. The bot needs the **Kick Members** or **Ban Members** permission, and its role must be above the member's roles. Start panels warn members about it.",
        "",
        "Changes are saved as soon as you choose, and anyone partway through the quiz will have to start over. Posted start panels are updated automatically.",
      ].join("\n"),
    ),
    components: [
      select(
        ids.failAction(gate.id),
        "On failure",
        FAIL_ACTIONS.map(({ value, label }) => ({ label: `On failure: ${label}`, value, default: value === gate.failAction })),
      ),
      row({
        type: ComponentType.RoleSelect,
        custom_id: ids.failRoles(gate.id),
        placeholder: "Roles to give on failure (none)",
        min_values: 0,
        max_values: MAX_FAIL_ROLES,
        ...(failRolesOf(gate).length && { default_values: defaultRoles(failRolesOf(gate)) }),
      }),
      row(button(ids.conditions(gate.id), "Back", Secondary)),
    ],
  };
}

export function passScreen(gate: Gate, flow: Flow = "admin"): Message {
  const ids = idsOf(flow);
  const { passType, passThreshold } = gate;
  const total = totalQuestions(gate.rules);
  const max = total || MAX_QUESTIONS_PER_SESSION;
  const percentage = passType === "percentage" ? passThreshold : undefined;
  const correct = passType === "count" ? passThreshold : undefined;
  const counts = withCurrent(
    withCurrent(
      COUNT_PRESETS.filter((n) => n <= max),
      max,
    ),
    correct,
  );
  const countNote = (n: number) => (!total || n < total ? "" : n === total ? " (all questions)" : " (more than the quiz has)");
  return {
    ...infoEmbed(
      `Pass condition: ${truncate(gate.title, 100)}`,
      [
        `**Current: ${formatPass(gate)}**`,
        `Questions: ${total ? `${total} in total` : "Not set"}`,
        ...unreachableNotice(gate),
        "",
        "Use the first menu to require every answer or a percentage to be correct, or the second menu to require a number of correct answers. For a value that is not listed, use the buttons below. A number of correct answers stays the same when you change the number of questions.",
        "",
        "Changes are saved as soon as you choose, and anyone partway through the quiz will have to start over. Posted start panels are updated automatically.",
      ].join("\n"),
    ),
    components: [
      select(ids.pass(gate.id), "All correct or a percentage", [
        { label: "All correct", value: "all", default: passType === "all" },
        ...withCurrent([...THRESHOLD_PRESETS], percentage)
          .sort((a, b) => b - a)
          .map((n) => ({ label: formatPass({ passType: "percentage", passThreshold: n }), value: String(n), default: n === percentage })),
      ]),
      select(
        ids.passCount(gate.id),
        "Number of correct answers",
        counts.map((n) => ({
          label: `${formatPass({ passType: "count", passThreshold: n })}${countNote(n)}`,
          value: String(n),
          default: n === correct,
        })),
      ),
      row(
        button(ids.enterPass(gate.id, "percentage"), "Enter a percentage", Secondary),
        button(ids.enterPass(gate.id, "count"), "Enter a number", Secondary),
        button(ids.conditions(gate.id), "Back", Secondary),
      ),
    ],
  };
}

export function timeLimitScreen(gate: Gate, flow: Flow = "admin"): Message {
  const ids = idsOf(flow);
  return {
    ...infoEmbed(
      `Time limit: ${truncate(gate.title, 100)}`,
      [
        "The time limit covers the whole quiz. It starts when a member starts the quiz and keeps running if they close it or come back later.",
        "",
        "When time runs out, the attempt counts as not passed, and the retry cooldown starts from that moment. Without a time limit, an unfinished attempt just expires 24 hours after it was started.",
        "",
        "Previews and for-fun quizzes have the same time limit, but never lead to a cooldown.",
        "",
        "Changes are saved as soon as you choose, and anyone partway through the quiz will have to start over. Posted start panels are updated automatically.",
      ].join("\n"),
    ),
    components: [
      select(
        ids.setTimeLimit(gate.id),
        "Time limit",
        TIME_LIMIT_PRESETS.map((n) => ({
          label: `Time limit: ${formatTimeLimit({ timeLimitSeconds: n || null })}`,
          value: String(n),
          default: n === (gate.timeLimitSeconds ?? 0),
        })),
      ),
      row(button(ids.conditions(gate.id), "Back", Secondary)),
    ],
  };
}

export function postScreen(gate: Gate, flow: Flow = "admin"): Message {
  const ids = idsOf(flow);
  return {
    ...infoEmbed(`Post start panel: ${truncate(gate.title, 100)}`, "Choose a channel for the start panel. It is posted as soon as you choose."),
    components: [
      row({
        type: ComponentType.ChannelSelect,
        custom_id: ids.channel(gate.id),
        placeholder: "Channel to post in",
        channel_types: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
      }),
      flow === "setup" ? row(button(setupId.review(gate.id), "Back: Review", Secondary)) : backToGate(gate),
    ],
  };
}

export const deleteScreen = (gate: Gate, panels: PanelCounts): Message => ({
  ...infoEmbed(
    `Delete "${truncate(gate.title, 100)}"?`,
    [
      "Attempt records are deleted too, and this cannot be undone. Roles already granted are kept. To stop new attempts for a while, use **Pause** instead.",
      `\nThe button on ${panels.total === 1 ? "its 1 start panel" : `its ${panels.total} start panels`} will be turned off. Panels posted by an older version of the bot are counted only after someone presses them. Otherwise, their button is turned off the next time it is pressed.`,
    ].join("\n"),
  ),
  components: [
    row(
      button(adminId.confirmDelete(gate.id), "Delete", Danger),
      button(adminId.gate(gate.id), "Cancel", Secondary),
    ),
  ],
});

export function packsScreen(packs: PackSummary[], page = 0): Message {
  const lines = packs.map(
    (p) =>
      `**${p.name}** (\`${p.slug}\`) • ${sourceLabel(p.source)} • ${plural(p.questionCount, "question")}${p.difficulty ? ` • ${p.difficulty}` : ""}`,
  );
  const own = packs.filter((p) => p.source === "guild");
  const { items, pager } = paginate(own, page, adminId.packsPage);
  const choose = own.length
    ? [
        select(
          adminId.openPack,
          "Download or delete a pack of this server",
          items.map((p) => ({
            label: truncate(p.name, 100),
            value: p.id,
            description: `${p.slug} • ${plural(p.questionCount, "question")}`,
          })),
        ),
        ...pager,
      ]
    : [];
  return {
    ...infoEmbed("Quiz packs", joinLines(lines) || "No quiz packs are available."),
    components: [...choose, row(button(adminId.categories, "View by category", Secondary))],
  };
}

export const packScreen = (pack: GuildPack): Message => ({
  ...infoEmbed(
    truncate(pack.name, 256),
    [
      `Slug: \`${pack.slug}\``,
      `Questions: ${pack.questions.length}`,
      ...(pack.description ? [`\n${pack.description}`] : []),
      "\nTo change it, download the file, edit it and use **Upload quiz pack** with the same slug.",
    ].join("\n"),
  ),
  components: [
    row(
      button(adminId.download(pack.id), "Download", Primary),
      button(adminId.deletePack(pack.id), "Delete", Danger),
      button(adminId.packs, "Back to list", Secondary),
    ),
  ],
});

export interface PackChangeView {
  confirmationId: string;
  /** 現在のパック */
  pack: GuildPack;
  /** アップロードされたファイルの問題数。null なら削除 */
  questionCount: number | null;
  impact: GateImpact[];
  /** 前に示した確認から影響が変わったため、もう一度確認するとき true */
  changed: boolean;
}

/** パックの更新・削除の確認画面。関係するゲートへの影響を示す。 */
export function packChangeScreen({ confirmationId, pack, questionCount, impact, changed }: PackChangeView): Message {
  const deleting = questionCount === null;
  const breaking = impact.filter((gate) => gate.status === "breaks").length;
  const status = {
    breaks: " — ⚠️ cannot be started after this",
    unavailable: " — already cannot be started, and still cannot after this",
    ok: "",
  };
  const lines = [
    ...(changed ? ["🔄 The effect on your gates changed since the last screen, so nothing was changed yet. Please check again.\n"] : []),
    deleting
      ? `Its ${plural(pack.questions.length, "question")} will be deleted, and this cannot be undone.`
      : `Its ${plural(pack.questions.length, "question")} will be replaced with the ${plural(questionCount, "question")} in your file. The pack has not been changed yet.`,
    ...(breaking
      ? [`\n⚠️ **${plural(breaking, "gate")} will not have enough questions.** Nobody can start ${breaking === 1 ? "it" : "them"} until you add questions or revise **Questions**.`]
      : []),
    impact.length ? "\nGates that use these questions:" : "\nNo gate uses these questions.",
    ...impact.map((gate) => `• ${truncate(gate.title, 100)}${status[gate.status]}`),
    "\nThis confirmation expires in 15 minutes.",
  ];
  return {
    ...infoEmbed(`${deleting ? "Delete" : "Update"} quiz pack "${truncate(pack.name, 100)}"?`, joinLines(lines)),
    components: [
      row(
        button(adminId.confirmPack(confirmationId), deleting ? "Delete" : "Update anyway", Danger),
        button(adminId.cancelPack(confirmationId), "Cancel", Secondary),
      ),
    ],
  };
}

export function categoriesScreen(categories: CategorySummary[]): Message {
  const lines = categories.map((c) =>
    [`\`${c.category}\``, sourceLabel(c.source), plural(c.questionCount, "question"), ...c.difficulties].join(" • "),
  );
  return {
    ...infoEmbed("Categories (counts include subcategories)", joinLines(lines) || "No categories are available."),
    components: [row(button(adminId.packs, "View by pack", Secondary))],
  };
}

export interface LogChannel {
  key: "logChannelId" | "attemptLogChannelId" | "adminLogChannelId";
  name: string;
  /** 投稿される内容 */
  contents: string;
  unset: string;
  /** すべてのゲートの成績や操作が見えるため、設定を管理者に限るか */
  administratorOnly: boolean;
}

/** 用途ごとのログチャンネル。キーは選択メニューの操作名 */
export const LOG_CHANNELS = {
  "log-channel": {
    key: "logChannelId",
    name: "Error log",
    contents:
      "Bot errors and who triggered them. Problems that staff need to fix also mention the alert role, at most once an hour per problem.",
    unset: "Not set (errors are not posted)",
    administratorOnly: false,
  },
  "attempt-log-channel": {
    key: "attemptLogChannelId",
    name: "Quiz results log",
    contents:
      "The gate, member, score and time of every finished attempt, and whether the role was given, including after a retry. An attempt that ran out of time may be posted up to about an hour late. Previews and for-fun quizzes are left out.",
    unset: "Not set (results are not posted)",
    administratorOnly: true,
  },
  "admin-log-channel": {
    key: "adminLogChannelId",
    name: "Admin action log",
    contents:
      "Who changed what and when: gates, start panels, quiz packs, cleared cooldowns and these log settings. Only changes that were saved are posted.",
    unset: "Not set (admin actions are not posted)",
    administratorOnly: true,
  },
} as const satisfies Record<string, LogChannel>;

/**
 * `administrator` は操作者が管理者か。管理者でなければ、管理者だけが設定できるログの選択を無効にする。
 * `unmentionable` は、選んだロールがそのままではメンションできないとき true
 */
export function logsScreen(settings: LogSettings, administrator: boolean, unmentionable = false): Message {
  const { alertRoleId } = settings;
  const channels = Object.entries(LOG_CHANNELS);
  const lines = [
    "Each log is off until you choose a channel for it. The bot posts a test message first. Clear a selection to turn that log off.",
    "",
    "🔒 **Use staff-only channels.** Everyone who can see the channel can see what is posted. Questions, answers and quiz files are never posted, and only the alert role is ever mentioned.",
    "",
    `**Who can change these:** The error log and its alert role need **Manage Server**. The quiz results and admin action logs cover every gate, so they need **Administrator**.${administrator ? "" : " You don't have it, so their menus are turned off."}`,
    ...channels.flatMap(([, { key, name, contents, unset }]) => [
      "",
      `**${name}:** ${settings[key] ? `<#${settings[key]}>` : unset}`,
      contents,
      ...(key === "logChannelId" ? [`Alert role: ${alertRoleId ? `<@&${alertRoleId}>` : "Not set (nobody is mentioned)"}`] : []),
    ]),
    ...(unmentionable
      ? ["\n⚠️ This role is not mentionable. Turn on **Allow anyone to @mention this role**, or give the bot the **Mention Everyone** permission in the error log channel. Otherwise nobody is notified."]
      : []),
  ];
  const [errorChannel, ...otherChannels] = channels.map(([action, { key, name, administratorOnly }]) => {
    const channelId = settings[key];
    return row({
      type: ComponentType.ChannelSelect,
      custom_id: `admin:${action}`,
      placeholder: `${name} channel (none)`,
      disabled: administratorOnly && !administrator,
      channel_types: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
      min_values: 0,
      ...(channelId && { default_values: [{ id: channelId, type: SelectMenuDefaultValueType.Channel }] }),
    });
  });
  return {
    ...infoEmbed("Logs", lines.join("\n")),
    components: [
      errorChannel!,
      row({
        type: ComponentType.RoleSelect,
        custom_id: adminId.alertRole,
        placeholder: "Alert role for the error log (none)",
        min_values: 0,
        ...(alertRoleId && { default_values: [{ id: alertRoleId, type: SelectMenuDefaultValueType.Role }] }),
      }),
      ...otherChannels,
    ],
  };
}

export const practiceLabel = ({ source, category }: CategoryRef) => `${categoryLabel(category)} (${sourceLabel(source)})`;

// ---- フォーム --------------------------------------------------------------

const defaultRoles = (ids: string[]) => ids.map((id) => ({ id, type: SelectMenuDefaultValueType.Role as const }));

/** ゲートの作成・基本設定の編集。`gate` を渡すと現在の値を入れておく。`step` は、作成中なら保存した後に戻る画面 */
export const gateModal = (gate?: Gate, step?: SetupStep): APIModalInteractionResponse => ({
  type: InteractionResponseType.Modal,
  data: {
    custom_id: !gate ? adminId.newGate : step ? setupId.saveEdit(gate, step) : adminId.saveEdit(gate),
    title: gate ? "Title & roles" : "Create gate",
    components: [
      {
        type: ComponentType.Label,
        label: "Title",
        component: {
          type: ComponentType.TextInput,
          custom_id: field.title,
          style: TextInputStyle.Short,
          max_length: 100,
          required: true,
          ...(gate && { value: gate.title }),
        },
      },
      {
        type: ComponentType.Label,
        label: "Description (optional)",
        description: "Shown on the start panel",
        component: {
          type: ComponentType.TextInput,
          custom_id: field.description,
          style: TextInputStyle.Paragraph,
          max_length: 2000,
          required: false,
          ...(gate?.description && { value: gate.description }),
        },
      },
      {
        type: ComponentType.Label,
        label: "Roles granted on passing",
        description: `Up to ${MAX_GRANT_ROLES}. Changing them ends passes that have not received every role yet.`,
        component: {
          type: ComponentType.RoleSelect,
          custom_id: field.role,
          min_values: 1,
          max_values: MAX_GRANT_ROLES,
          required: true,
          ...(gate && { default_values: defaultRoles(targetsOf(gate).grant) }),
        },
      },
      {
        type: ComponentType.Label,
        label: "Roles removed after passing (optional)",
        description: "Removed once the member has every role above. Only administrators can change this.",
        component: {
          type: ComponentType.RoleSelect,
          custom_id: field.remove,
          min_values: 0,
          max_values: MAX_REMOVE_ROLES,
          required: false,
          ...(gate?.removeRoleIds.length && { default_values: defaultRoles(targetsOf(gate).remove) }),
        },
      },
    ],
  },
});

/** 合格に必要な正答率か正答数の入力。今と同じ種類なら、現在の値を入れておく。 */
export function passModal(gate: Gate, type: PassInput, flow: Flow = "admin"): APIModalInteractionResponse {
  const { max, title, label } = PASS_INPUTS[type];
  const total = totalQuestions(gate.rules);
  return {
    type: InteractionResponseType.Modal,
    data: {
      custom_id: idsOf(flow).saveEnteredPass(gate, type),
      title,
      components: [
        {
          type: ComponentType.Label,
          label,
          description: `A whole number from 1 to ${max}.${total ? ` This quiz has ${plural(total, "question")}.` : ""}`,
          component: {
            type: ComponentType.TextInput,
            custom_id: field.threshold,
            style: TextInputStyle.Short,
            max_length: String(max).length,
            required: true,
            ...(gate.passType === type && { value: String(gate.passThreshold) }),
          },
        },
      ],
    },
  };
}

export const importModal = (): APIModalInteractionResponse => ({
  type: InteractionResponseType.Modal,
  data: {
    custom_id: adminId.import,
    title: "Upload quiz pack",
    components: [
      {
        type: ComponentType.Label,
        label: "Quiz pack file",
        description: ".yaml / .yml / .json (up to 512KB). A pack with the same slug is updated.",
        component: { type: ComponentType.FileUpload, custom_id: field.file, required: true },
      },
    ],
  },
});
