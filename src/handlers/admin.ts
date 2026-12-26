import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  InteractionResponseType,
  MessageFlags,
  PermissionFlagsBits,
  type APIApplicationCommandInteraction,
  type APIChatInputApplicationCommandGuildInteraction,
  type APIInteractionResponse,
  type APIRole,
} from "discord-api-types/v10";
import type { Gate } from "../db/schema";
import { ephemeralReply, infoEmbed, joinLines, panelMessage, publicReply, sessionMessage, truncate } from "../discord/messages";
import { editOriginalResponse } from "../discord/rest";
import { UserFacingError } from "../errors";
import { normalizeCategory } from "../quiz/category";
import { detectFormat, MAX_FILE_BYTES, parseQuizPack, slugSchema } from "../quiz/format";
import { formatRules, parseRules, type QuizSource } from "../quiz/rules";
import { drawQuestionIds, InsufficientQuestionsError } from "../quiz/sampling";
import { deleteGate, findGateBySlug, listGates, upsertGate } from "../services/gates";
import { findCandidates, listCategories, listPacks, upsertPack } from "../services/packs";
import { startCategoryPreview, startGatePreview } from "../services/sessions";
import type { HandlerContext } from "./context";

type GuildCommand = APIChatInputApplicationCommandGuildInteraction;

const DOWNLOAD_TIMEOUT_MS = 10_000;

/** 「サーバー管理」だけを持つ人がゲート経由で自分より強い権限を得るのを防ぐ対象 */
const SENSITIVE_PERMISSIONS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.MentionEveryone,
].reduce((all, bit) => all | bit, 0n);

const isAdministrator = (permissions: bigint) => (permissions & PermissionFlagsBits.Administrator) !== 0n;

class Options {
  private readonly values: Map<string, string | number | boolean>;

  constructor(options: readonly { name: string; value?: string | number | boolean }[]) {
    this.values = new Map(options.flatMap((o) => (o.value === undefined ? [] : [[o.name, o.value] as const])));
  }
  string = (name: string) => this.get<string>(name, "string");
  number = (name: string) => this.get<number>(name, "number");
  boolean = (name: string) => this.get<boolean>(name, "boolean");
  required(name: string): string {
    const value = this.string(name);
    if (!value) throw new UserFacingError(`\`${name}\` を指定してください。`);
    return value;
  }
  private get<T>(name: string, type: string): T | undefined {
    const value = this.values.get(name);
    return typeof value === type ? (value as T) : undefined;
  }
}

function parseSlug(value: string): string {
  const result = slugSchema.safeParse(value);
  if (!result.success) throw new UserFacingError(`slug は${result.error.issues[0]!.message}`);
  return result.data;
}

async function requireGate(ctx: HandlerContext, guildId: string, options: Options): Promise<Gate> {
  const slug = parseSlug(options.required("slug"));
  const gate = await findGateBySlug(ctx.db, guildId, slug);
  if (!gate) throw new UserFacingError(`ゲート \`${slug}\` が見つかりません。\`/quiz-admin gate-list\` で確認してください。`);
  return gate;
}

const participantOf = (interaction: GuildCommand) => ({
  guildId: interaction.guild_id,
  userId: interaction.member.user.id,
});

// ---- import ----------------------------------------------------------------

async function download(ctx: HandlerContext, url: string): Promise<string> {
  const tooLarge = () => new UserFacingError(`ファイルが大きすぎます（上限 ${MAX_FILE_BYTES / 1024}KB）。`);
  let response: Response;
  try {
    response = await ctx.fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch {
    throw new UserFacingError("ファイルをダウンロードできませんでした。");
  }
  if (!response.ok) throw new UserFacingError(`ファイルをダウンロードできませんでした（HTTP ${response.status}）。`);
  if (Number(response.headers.get("content-length") ?? 0) > MAX_FILE_BYTES) throw tooLarge();

  // Content-Length は信用せず、読み込みながら上限を確認する
  const decoder = new TextDecoder();
  let content = "";
  let size = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_FILE_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    content += decoder.decode(value, { stream: true });
  }
  return content + decoder.decode();
}

function importSource(interaction: GuildCommand, options: Options) {
  const attachmentId = options.string("file");
  const url = options.string("url");
  if (Boolean(attachmentId) === Boolean(url)) {
    throw new UserFacingError("`file` と `url` のどちらか一方を指定してください。");
  }
  if (attachmentId) {
    const attachment = interaction.data.resolved?.attachments?.[attachmentId];
    if (!attachment) throw new UserFacingError("添付ファイルを取得できませんでした。");
    const format = detectFormat(attachment.filename);
    if (!format) throw new UserFacingError("対応しているファイルは .yaml / .yml / .json です。");
    return { url: attachment.url, format, sourceUrl: null };
  }
  const parsed = URL.parse(url!);
  if (parsed?.protocol !== "https:") throw new UserFacingError("`url` には https の URL を指定してください。");
  // JSON は YAML のサブセットなので、拡張子で判別できなければ YAML として読む
  return { url: parsed.href, format: detectFormat(parsed.pathname) ?? ("yaml" as const), sourceUrl: parsed.href };
}

function handleImport(ctx: HandlerContext, interaction: GuildCommand, options: Options): APIInteractionResponse {
  const source = importSource(interaction, options);
  const run = async (): Promise<string> => {
    try {
      const pack = parseQuizPack(await download(ctx, source.url), source.format);
      await upsertPack(ctx.env.DB, pack, { guildId: interaction.guild_id, sourceUrl: source.sourceUrl });
      const categories = [...new Set(pack.questions.map((q) => `\`guild:${q.category}\``))].sort();
      return `✅ クイズパック「${pack.name}」（\`${pack.slug}\`）を登録しました。\n問題数: ${pack.questions.length}\nカテゴリ: ${categories.join(", ")}`;
    } catch (error) {
      if (error instanceof UserFacingError) return `❌ ${error.message}`;
      console.error("Quiz import failed", error);
      return "❌ 登録中にエラーが発生しました。時間をおいて再度お試しください。";
    }
  };
  // ダウンロードが3秒を超えうるため、先に応答してから結果で上書きする
  ctx.waitUntil(
    run()
      .then((content) =>
        editOriginalResponse(
          ctx.fetch,
          { applicationId: interaction.application_id, token: interaction.token },
          { content: truncate(content, 2000), allowed_mentions: { parse: [] } },
        ),
      )
      .catch((error) => console.error("Failed to report import result", error)),
  );
  return {
    type: InteractionResponseType.DeferredChannelMessageWithSource,
    data: { flags: MessageFlags.Ephemeral },
  };
}

// ---- lists -----------------------------------------------------------------

async function handlePacks(ctx: HandlerContext, guildId: string) {
  const packs = await listPacks(ctx.db, guildId);
  if (packs.length === 0) return ephemeralReply("利用できるクイズパックはありません。");
  const lines = packs.map(
    (p) => `\`${p.source}\` **${p.name}** (\`${p.slug}\`) ・ ${p.questionCount}問${p.difficulty ? ` ・ ${p.difficulty}` : ""}`,
  );
  return ephemeralReply(infoEmbed("クイズパック", joinLines(lines)));
}

async function handleCategories(ctx: HandlerContext, guildId: string, options: Options) {
  const source = (options.string("source") ?? "all") as QuizSource | "all";
  const under = options.string("category");
  const categories = await listCategories(ctx.db, guildId, { source, under: under && normalizeCategory(under) });
  if (categories.length === 0) return ephemeralReply("該当するカテゴリはありません。");
  const lines = categories.map(
    (c) =>
      `\`${c.source}:${c.category}\` ・ ${c.questionCount}問${c.difficulties.length ? ` ・ ${c.difficulties.join(", ")}` : ""}`,
  );
  return ephemeralReply(infoEmbed("カテゴリ（問題数は配下を含む）", joinLines(lines)));
}

// ---- gates -----------------------------------------------------------------

const describeGate = (gate: Gate): string =>
  [
    `**${gate.title}** (\`${gate.slug}\`) → <@&${gate.roleId}>`,
    `出題: \`${truncate(formatRules(gate.rules), 1000)}\``,
    `合格条件: ${gate.passType === "all" ? "全問正解" : `正答率${gate.passThreshold}%以上`} ・ 再挑戦まで${gate.cooldownSeconds}秒 ・ 解説${gate.showExplanations ? "あり" : "なし"}`,
  ].join("\n");

function assertAssignableRole(role: APIRole | undefined, guildId: string, permissions: bigint): asserts role is APIRole {
  if (!role) throw new UserFacingError("`role` を指定してください。");
  if (role.id === guildId || role.managed) {
    throw new UserFacingError("@everyone や、連携サービスが管理するロールは指定できません。");
  }
  const missing = BigInt(role.permissions) & SENSITIVE_PERMISSIONS & ~permissions;
  if (missing !== 0n && !isAdministrator(permissions)) {
    throw new UserFacingError("自分が持っていない管理権限を含むロールは指定できません。");
  }
}

async function handleGateCreate(ctx: HandlerContext, interaction: GuildCommand, options: Options) {
  const guildId = interaction.guild_id;
  const role = interaction.data.resolved?.roles?.[options.required("role")];
  assertAssignableRole(role, guildId, BigInt(interaction.member.permissions));

  const rules = parseRules(options.required("rules"));
  const passThreshold = options.number("pass_threshold");
  const passType =
    (options.string("pass_type") as Gate["passType"] | undefined) ??
    (passThreshold === undefined ? undefined : "percentage");
  const gate = await upsertGate(
    ctx.db,
    {
      guildId,
      slug: parseSlug(options.required("slug")),
      title: options.required("title"),
      roleId: role.id,
      rules,
      description: options.string("description"),
      passType,
      passThreshold,
      cooldownSeconds: options.number("cooldown_seconds"),
      showExplanations: options.boolean("show_explanations"),
      shuffleQuestions: options.boolean("shuffle_questions"),
      shuffleChoices: options.boolean("shuffle_choices"),
    },
    ctx.now(),
  );

  let warning = "";
  try {
    drawQuestionIds(await findCandidates(ctx.db, guildId, rules), rules);
  } catch (error) {
    if (!(error instanceof InsufficientQuestionsError)) throw error;
    warning = `\n\n⚠️ ${error.message}\n問題を追加するかルールを見直すまで、このクイズは開始できません。`;
  }
  return ephemeralReply(infoEmbed("ゲートを保存しました", describeGate(gate) + warning));
}

async function handleGateList(ctx: HandlerContext, guildId: string) {
  const gates = await listGates(ctx.db, guildId);
  if (gates.length === 0) return ephemeralReply("ゲートはまだありません。`/quiz-admin gate-create` で作成できます。");
  return ephemeralReply(infoEmbed("ゲート", joinLines(gates.map(describeGate), "\n\n")));
}

async function handleGateDelete(ctx: HandlerContext, guildId: string, options: Options) {
  const slug = parseSlug(options.required("slug"));
  if (!(await deleteGate(ctx.db, guildId, slug))) throw new UserFacingError(`ゲート \`${slug}\` が見つかりません。`);
  return ephemeralReply(`ゲート \`${slug}\` を削除しました。投稿済みのパネルは手動で削除してください。`);
}

// ---- previews --------------------------------------------------------------

async function handlePreviewGate(ctx: HandlerContext, interaction: GuildCommand, options: Options) {
  const gate = await requireGate(ctx, interaction.guild_id, options);
  const session = await startGatePreview(ctx, participantOf(interaction), gate);
  return ephemeralReply(sessionMessage({ session, gate }));
}

async function handlePreviewCategory(ctx: HandlerContext, interaction: GuildCommand, options: Options) {
  const session = await startCategoryPreview(ctx, participantOf(interaction), {
    source: options.required("source") === "guild" ? "guild" : "builtin",
    category: normalizeCategory(options.required("category")),
    count: options.number("count") ?? 5,
  });
  return ephemeralReply(sessionMessage({ session, gate: null }));
}

// ---- dispatch --------------------------------------------------------------

const isGuildChatCommand = (interaction: APIApplicationCommandInteraction): interaction is GuildCommand =>
  interaction.data.type === ApplicationCommandType.ChatInput &&
  interaction.guild_id !== undefined &&
  interaction.member !== undefined;

export async function handleCommand(
  ctx: HandlerContext,
  interaction: APIApplicationCommandInteraction,
): Promise<APIInteractionResponse> {
  if (interaction.data.name !== "quiz-admin") throw new UserFacingError("不明なコマンドです。");
  if (!isGuildChatCommand(interaction)) throw new UserFacingError("このコマンドはサーバー内でのみ使えます。");

  // default_member_permissions はサーバー側の設定で上書きできるため、ここでも確認する
  const permissions = BigInt(interaction.member.permissions);
  if (!isAdministrator(permissions) && (permissions & PermissionFlagsBits.ManageGuild) === 0n) {
    throw new UserFacingError("このコマンドには「サーバー管理」権限が必要です。");
  }

  const subcommand = interaction.data.options?.[0];
  if (subcommand?.type !== ApplicationCommandOptionType.Subcommand) throw new UserFacingError("不明なコマンドです。");
  const options = new Options((subcommand.options ?? []) as ConstructorParameters<typeof Options>[0]);
  const guildId = interaction.guild_id;

  switch (subcommand.name) {
    case "import":
      return handleImport(ctx, interaction, options);
    case "packs":
      return handlePacks(ctx, guildId);
    case "categories":
      return handleCategories(ctx, guildId, options);
    case "gate-create":
      return handleGateCreate(ctx, interaction, options);
    case "gate-list":
      return handleGateList(ctx, guildId);
    case "gate-delete":
      return handleGateDelete(ctx, guildId, options);
    case "panel-post":
      return publicReply(panelMessage(await requireGate(ctx, guildId, options)));
    case "preview-gate":
      return handlePreviewGate(ctx, interaction, options);
    case "preview-category":
      return handlePreviewCategory(ctx, interaction, options);
    default:
      throw new UserFacingError("不明なコマンドです。");
  }
}
