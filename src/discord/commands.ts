import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ApplicationIntegrationType,
  InteractionContextType,
  PermissionFlagsBits,
  type APIApplicationCommandBasicOption,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from "discord-api-types/v10";
import { MAX_QUESTIONS_PER_SESSION } from "../quiz/rules";

const subcommand = (name: string, description: string, options: APIApplicationCommandBasicOption[] = []) => ({
  type: ApplicationCommandOptionType.Subcommand as const,
  name,
  description,
  options,
});

const gateSlug = { type: ApplicationCommandOptionType.String as const, name: "slug", description: "ゲートの slug", required: true, max_length: 64 };
const sourceChoices = [
  { name: "組み込み (builtin)", value: "builtin" },
  { name: "このサーバー専用 (guild)", value: "guild" },
];

export const quizAdminCommand: RESTPostAPIChatInputApplicationCommandsJSONBody = {
  type: ApplicationCommandType.ChatInput,
  name: "quiz-admin",
  description: "クイズゲートの管理",
  default_member_permissions: PermissionFlagsBits.ManageGuild.toString(),
  contexts: [InteractionContextType.Guild],
  integration_types: [ApplicationIntegrationType.GuildInstall],
  options: [
    subcommand("import", "クイズパックをこのサーバーに登録・更新します（file か url のどちらか）", [
      { type: ApplicationCommandOptionType.Attachment, name: "file", description: ".yaml / .yml / .json ファイル" },
      { type: ApplicationCommandOptionType.String, name: "url", description: "クイズファイルの https URL" },
    ]),
    subcommand("packs", "利用できるクイズパックを一覧表示します"),
    subcommand("categories", "利用できるカテゴリを一覧表示します", [
      {
        type: ApplicationCommandOptionType.String,
        name: "source",
        description: "対象（既定: all）",
        choices: [{ name: "すべて (all)", value: "all" }, ...sourceChoices],
      },
      { type: ApplicationCommandOptionType.String, name: "category", description: "このカテゴリ以下だけを表示", max_length: 200 },
    ]),
    subcommand("gate-create", "ゲートを作成・更新します（更新時、省略した任意項目は現在の値のまま）", [
      gateSlug,
      { type: ApplicationCommandOptionType.String, name: "title", description: "パネルに表示するタイトル", required: true, max_length: 100 },
      { type: ApplicationCommandOptionType.Role, name: "role", description: "合格時に付与するロール", required: true },
      {
        type: ApplicationCommandOptionType.String,
        name: "rules",
        description: "出題ルール 例: builtin:physics=5, guild:math/algebra=5",
        required: true,
        max_length: 4000,
      },
      { type: ApplicationCommandOptionType.String, name: "description", description: "パネルに表示する説明", max_length: 2000 },
      {
        type: ApplicationCommandOptionType.String,
        name: "pass_type",
        description: "合格条件（既定: 全問正解）",
        choices: [
          { name: "全問正解 (all)", value: "all" },
          { name: "正答率 (percentage)", value: "percentage" },
        ],
      },
      {
        type: ApplicationCommandOptionType.Integer,
        name: "pass_threshold",
        description: "合格に必要な正答率 %（pass_type 省略時は percentage になります）",
        min_value: 1,
        max_value: 100,
      },
      {
        type: ApplicationCommandOptionType.Integer,
        name: "cooldown_seconds",
        description: "不合格後に再挑戦できるまでの秒数（既定: 600）",
        min_value: 0,
        max_value: 2_592_000,
      },
      { type: ApplicationCommandOptionType.Boolean, name: "show_explanations", description: "終了時に正解と解説を表示する（既定: false）" },
      { type: ApplicationCommandOptionType.Boolean, name: "shuffle_questions", description: "問題の順番を入れ替える（既定: true）" },
      { type: ApplicationCommandOptionType.Boolean, name: "shuffle_choices", description: "選択肢の順番を入れ替える（既定: true）" },
    ]),
    subcommand("gate-list", "このサーバーのゲートを一覧表示します"),
    subcommand("gate-delete", "ゲートを削除します（受験記録も削除されます）", [gateSlug]),
    subcommand("panel-post", "クイズ開始パネルをこのチャンネルに投稿します", [gateSlug]),
    subcommand("preview-gate", "ゲートを試しに受験します（ロール・待機時間には影響しません）", [gateSlug]),
    subcommand("preview-category", "カテゴリの問題を試しに解きます", [
      { type: ApplicationCommandOptionType.String, name: "source", description: "問題の提供元", required: true, choices: sourceChoices },
      { type: ApplicationCommandOptionType.String, name: "category", description: "カテゴリ 例: math/algebra", required: true, max_length: 200 },
      {
        type: ApplicationCommandOptionType.Integer,
        name: "count",
        description: "問題数（既定: 5）",
        min_value: 1,
        max_value: MAX_QUESTIONS_PER_SESSION,
      },
    ]),
  ],
};
