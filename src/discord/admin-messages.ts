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
import { MAX_QUESTIONS_PER_SESSION, totalQuestions, type CategoryRef, type GateRule, type QuizSource } from "../quiz/rules";
import type { CategorySummary, PackSummary } from "../services/packs";
import { button, infoEmbed, joinLines, row, truncate } from "./messages";

type Message = APIInteractionResponseCallbackData;
type Row = APIActionRowComponent<APIComponentInMessageActionRow>;

const PAGE_SIZE = 25;
const COUNT_PRESETS = [1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50];
const THRESHOLD_PRESETS = [90, 80, 70, 60, 50];
const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const COOLDOWN_PRESETS = [0, MINUTE, 5 * MINUTE, 10 * MINUTE, 30 * MINUTE, HOUR, 6 * HOUR, 12 * HOUR, DAY, 3 * DAY, 7 * DAY];

/** カテゴリ選択の対象がゲートではなく試し解きであることを表す */
export const PRACTICE = "practice";

/** 合格条件の画面でまとめて切り替えるオプション */
export const GATE_FLAGS = [
  { key: "shuffleQuestions", label: "問題の順番を入れ替える" },
  { key: "shuffleChoices", label: "選択肢の順番を入れ替える" },
  { key: "showExplanations", label: "終了時に正解と解説を表示する" },
] as const satisfies { key: keyof Gate; label: string }[];

export const field = { title: "title", description: "description", role: "role", file: "file" } as const;

export const adminId = {
  gates: (page = 0) => `admin:gates:${page}`,
  openGate: "admin:open",
  newGate: "admin:new",
  import: "admin:import",
  packs: "admin:packs",
  categories: "admin:categories",
  gate: (id: string) => `admin:gate:${id}`,
  edit: (id: string) => `admin:edit:${id}`,
  /** `target` はゲートの id か PRACTICE */
  rules: (target: string, page = 0) => `admin:rules:${target}:${page}`,
  category: (target: string) => `admin:category:${target}`,
  count: (target: string, key: string) => `admin:count:${target}:${key}`,
  conditions: (id: string) => `admin:conditions:${id}`,
  pass: (id: string) => `admin:pass:${id}`,
  cooldown: (id: string) => `admin:cooldown:${id}`,
  flags: (id: string) => `admin:flags:${id}`,
  post: (id: string) => `admin:post:${id}`,
  channel: (id: string) => `admin:channel:${id}`,
  preview: (id: string) => `admin:preview:${id}`,
  delete: (id: string) => `admin:delete:${id}`,
  confirmDelete: (id: string) => `admin:confirm-delete:${id}`,
};

// ---- 部品 ------------------------------------------------------------------

const { Primary, Secondary, Success, Danger } = ButtonStyle;

const select = (
  customId: string,
  placeholder: string,
  options: APISelectMenuOption[],
  range: { min_values?: number; max_values?: number } = {},
): Row => row({ type: ComponentType.StringSelect, custom_id: customId, placeholder, options, ...range });

function paginate<T>(items: readonly T[], requested: number, toId: (page: number) => string) {
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const page = Math.min(Math.max(requested || 0, 0), pages - 1);
  const pager: Row[] =
    pages === 1
      ? []
      : [
          row(
            button(toId(page - 1), "前へ", Secondary, page === 0),
            button(toId(page + 1), `次へ (${page + 1}/${pages})`, Secondary, page === pages - 1),
          ),
        ];
  return { items: items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE), pager };
}

const sourceLabel = (source: QuizSource) => (source === "builtin" ? "組み込み" : "サーバー専用");

const formatRule = (rule: GateRule) => `${rule.category}（${sourceLabel(rule.source)}） ${rule.count}問`;

function formatDuration(seconds: number): string {
  if (seconds === 0) return "なし";
  const units = [
    [DAY, "日"],
    [HOUR, "時間"],
    [MINUTE, "分"],
    [1, "秒"],
  ] as const;
  let rest = seconds;
  return units
    .flatMap(([size, unit]) => {
      const amount = Math.floor(rest / size);
      rest %= size;
      return amount > 0 ? [`${amount}${unit}`] : [];
    })
    .join("");
}

const formatPass = (gate: Gate) => (gate.passType === "all" ? "全問正解" : `正答率${gate.passThreshold}%以上`);

/** 候補にない現在の値（旧バージョンで設定したものなど）も選択肢に残す */
const withCurrent = (presets: number[], current: number | undefined) =>
  current === undefined || presets.includes(current) ? presets : [...presets, current].sort((a, b) => a - b);

// ---- 画面 ------------------------------------------------------------------

/** チャンネルに常設する管理パネル */
export const adminPanel = (): Message => ({
  ...infoEmbed(
    "🛠 クイズゲート管理",
    "ボタンから操作してください。操作画面は押した本人にだけ表示されます。\n使用には「サーバー管理」権限が必要です。",
  ),
  components: [
    row(
      button(adminId.gates(), "ゲートを管理", Primary),
      button(adminId.newGate, "ゲートを作成", Success),
      button(adminId.import, "クイズを登録", Secondary),
      button(adminId.packs, "クイズ一覧", Secondary),
      button(adminId.rules(PRACTICE), "カテゴリを試し解き", Secondary),
    ),
  ],
});

export function gateListScreen(gates: Gate[], page = 0): Message {
  if (gates.length === 0) {
    return {
      ...infoEmbed("ゲート", "ゲートはまだありません。"),
      components: [row(button(adminId.newGate, "ゲートを作成", Success))],
    };
  }
  const { items, pager } = paginate(gates, page, adminId.gates);
  return {
    ...infoEmbed("ゲート", `管理するゲートを選んでください（${gates.length}件）。`),
    components: [
      select(
        adminId.openGate,
        "ゲートを選択",
        items.map((gate) => ({
          label: truncate(gate.title, 100),
          value: gate.id,
          description: gate.rules.length ? `${totalQuestions(gate.rules)}問 ・ ${formatPass(gate)}` : "下書き（出題内容が未設定）",
        })),
      ),
      ...pager,
    ],
  };
}

export function gateScreen(gate: Gate, warning: string | null): Message {
  const draft = gate.rules.length === 0;
  const enabledFlags = GATE_FLAGS.filter(({ key }) => gate[key]).map(({ label }) => label);
  const description = [
    `付与するロール: <@&${gate.roleId}>`,
    `合格条件: ${formatPass(gate)}`,
    `再挑戦までの待機: ${formatDuration(gate.cooldownSeconds)}`,
    `オプション: ${enabledFlags.join("、") || "なし"}`,
    `出題内容: ${draft ? "未設定" : `合計${totalQuestions(gate.rules)}問`}`,
    ...gate.rules.map((rule) => `・${truncate(formatRule(rule), 100)}`),
    ...(draft ? ["\n📝 下書きです。「出題内容」を設定すると公開できます。"] : []),
    ...(warning ? [`\n⚠️ ${warning}\n問題を追加するか出題内容を見直すまで、このクイズは開始できません。`] : []),
  ];
  return {
    ...infoEmbed(gate.title, joinLines(description)),
    components: [
      row(
        button(adminId.edit(gate.id), "基本設定", Secondary),
        button(adminId.rules(gate.id), "出題内容", draft ? Primary : Secondary),
        button(adminId.conditions(gate.id), "合格条件など", Secondary),
      ),
      row(
        button(adminId.post(gate.id), "パネルを投稿", draft ? Secondary : Primary, draft),
        button(adminId.preview(gate.id), "試し解き", Secondary, draft),
        button(adminId.delete(gate.id), "削除", Danger),
        button(adminId.gates(), "一覧へ戻る", Secondary),
      ),
    ],
  };
}

const backToGate = (gate: Gate) => row(button(adminId.gate(gate.id), "戻る", Secondary));

export interface CategoryOption extends CategorySummary {
  key: string;
  /** ゲートに設定済みの問題数 */
  selected?: number;
}

/** 出題するカテゴリを選ぶ画面。`gate` が null なら試し解き用。 */
export function categoryScreen(gate: Gate | null, categories: CategoryOption[], page = 0): Message {
  const target = gate?.id ?? PRACTICE;
  const back = gate ? [backToGate(gate)] : [];
  if (categories.length === 0) {
    return {
      ...infoEmbed("カテゴリ", "出題できる問題がありません。管理パネルの「クイズを登録」から追加してください。"),
      components: back,
    };
  }
  const { items, pager } = paginate(categories, page, (p) => adminId.rules(target, p));
  const description = gate
    ? [
        "カテゴリを選ぶと、問題数の設定や変更ができます。親カテゴリを選ぶと配下も出題対象になります。",
        "",
        `**現在の出題内容: ${totalQuestions(gate.rules)} / ${MAX_QUESTIONS_PER_SESSION}問**`,
        ...(gate.rules.length ? gate.rules.map((rule) => `・${truncate(formatRule(rule), 100)}`) : ["未設定"]),
      ]
    : ["試しに解くカテゴリを選んでください。ロールや待機時間には影響しません。"];
  return {
    ...infoEmbed(gate ? `出題内容: ${truncate(gate.title, 100)}` : "カテゴリを試し解き", joinLines(description)),
    components: [
      select(
        adminId.category(target),
        "カテゴリを選択",
        items.map((c) => ({
          label: truncate(`${c.selected ? "✅ " : ""}${c.category}`, 100),
          value: c.key,
          description: truncate(
            [
              sourceLabel(c.source),
              `全${c.questionCount}問`,
              ...(c.selected ? [`${c.selected}問を出題`] : []),
              ...c.difficulties,
            ].join(" ・ "),
            100,
          ),
        })),
      ),
      ...pager,
      ...back,
    ],
  };
}

export function countScreen(gate: Gate | null, category: CategoryOption): Message {
  const target = gate?.id ?? PRACTICE;
  const { selected, questionCount } = category;
  const free = MAX_QUESTIONS_PER_SESSION - (gate ? totalQuestions(gate.rules) : 0) + (selected ?? 0);
  const max = Math.min(questionCount, free);
  const counts = withCurrent(
    COUNT_PRESETS.filter((n) => n <= max),
    max > 0 ? max : undefined,
  );
  const options: APISelectMenuOption[] = withCurrent(counts, selected).map((n) => ({
    label: n === questionCount ? `${n}問（すべて）` : `${n}問`,
    value: String(n),
    default: n === selected,
  }));
  if (selected) options.push({ label: "出題内容から外す", value: "0" });

  const lines = [`提供元: ${sourceLabel(category.source)}`, `登録されている問題: ${questionCount}問`];
  if (options.length === 0) lines.push(`\n合計が上限の${MAX_QUESTIONS_PER_SESSION}問に達しているため追加できません。`);
  return {
    ...infoEmbed(category.category, lines.join("\n")),
    components: [
      ...(options.length ? [select(adminId.count(target, category.key), "問題数を選択", options)] : []),
      row(button(adminId.rules(target), "カテゴリ選択へ戻る", Secondary)),
    ],
  };
}

export function conditionsScreen(gate: Gate): Message {
  const threshold = gate.passType === "percentage" ? gate.passThreshold : undefined;
  return {
    ...infoEmbed(`合格条件など: ${truncate(gate.title, 100)}`, "選択するとすぐに保存されます。受験中の人は最初からやり直しになります。"),
    components: [
      select(adminId.pass(gate.id), "合格条件", [
        { label: "合格条件: 全問正解", value: "all", default: threshold === undefined },
        ...withCurrent([...THRESHOLD_PRESETS], threshold)
          .sort((a, b) => b - a)
          .map((n) => ({ label: `合格条件: 正答率${n}%以上`, value: String(n), default: n === threshold })),
      ]),
      select(
        adminId.cooldown(gate.id),
        "再挑戦までの待機",
        withCurrent(COOLDOWN_PRESETS, gate.cooldownSeconds).map((n) => ({
          label: `再挑戦までの待機: ${formatDuration(n)}`,
          value: String(n),
          default: n === gate.cooldownSeconds,
        })),
      ),
      select(
        adminId.flags(gate.id),
        "オプション（なし）",
        GATE_FLAGS.map(({ key, label }) => ({ label, value: key, default: gate[key] })),
        { min_values: 0, max_values: GATE_FLAGS.length },
      ),
      backToGate(gate),
    ],
  };
}

export const postScreen = (gate: Gate): Message => ({
  ...infoEmbed(`パネルを投稿: ${truncate(gate.title, 100)}`, "開始パネルを投稿するチャンネルを選んでください。選ぶとすぐに投稿されます。"),
  components: [
    row({
      type: ComponentType.ChannelSelect,
      custom_id: adminId.channel(gate.id),
      placeholder: "投稿先のチャンネル",
      channel_types: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
    }),
    backToGate(gate),
  ],
});

export const deleteScreen = (gate: Gate): Message => ({
  ...infoEmbed(
    `「${truncate(gate.title, 100)}」を削除しますか？`,
    "受験記録も削除され、元に戻せません。付与済みのロールはそのまま残ります。",
  ),
  components: [
    row(
      button(adminId.confirmDelete(gate.id), "削除する", Danger),
      button(adminId.gate(gate.id), "キャンセル", Secondary),
    ),
  ],
});

export function packsScreen(packs: PackSummary[]): Message {
  const lines = packs.map(
    (p) =>
      `**${p.name}** (\`${p.slug}\`) ・ ${sourceLabel(p.source)} ・ ${p.questionCount}問${p.difficulty ? ` ・ ${p.difficulty}` : ""}`,
  );
  return {
    ...infoEmbed("クイズパック", joinLines(lines) || "利用できるクイズパックはありません。"),
    components: [row(button(adminId.categories, "カテゴリ別に表示", Secondary))],
  };
}

export function categoriesScreen(categories: CategorySummary[]): Message {
  const lines = categories.map((c) =>
    [`\`${c.category}\``, sourceLabel(c.source), `${c.questionCount}問`, ...c.difficulties].join(" ・ "),
  );
  return {
    ...infoEmbed("カテゴリ（問題数は配下を含む）", joinLines(lines) || "出題できるカテゴリはありません。"),
    components: [row(button(adminId.packs, "パック別に表示", Secondary))],
  };
}

export const practiceLabel = ({ source, category }: CategoryRef) => `${category}（${sourceLabel(source)}）`;

// ---- フォーム --------------------------------------------------------------

/** ゲートの作成・基本設定の編集。`gate` を渡すと現在の値を入れておく。 */
export const gateModal = (gate?: Gate): APIModalInteractionResponse => ({
  type: InteractionResponseType.Modal,
  data: {
    custom_id: gate ? adminId.edit(gate.id) : adminId.newGate,
    title: gate ? "基本設定" : "ゲートを作成",
    components: [
      {
        type: ComponentType.Label,
        label: "タイトル",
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
        label: "説明（任意）",
        description: "開始パネルに表示されます",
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
        label: "合格時に付与するロール",
        component: {
          type: ComponentType.RoleSelect,
          custom_id: field.role,
          required: true,
          ...(gate && { default_values: [{ id: gate.roleId, type: SelectMenuDefaultValueType.Role }] }),
        },
      },
    ],
  },
});

export const importModal = (): APIModalInteractionResponse => ({
  type: InteractionResponseType.Modal,
  data: {
    custom_id: adminId.import,
    title: "クイズを登録",
    components: [
      {
        type: ComponentType.Label,
        label: "クイズファイル",
        description: ".yaml / .yml / .json（512KBまで）。同じ slug のパックは更新されます",
        component: { type: ComponentType.FileUpload, custom_id: field.file, required: true },
      },
    ],
  },
});
