import {
  ApplicationCommandType,
  ComponentType,
  MessageFlags,
  PermissionFlagsBits,
  type APIApplicationCommandInteraction,
  type APIInteractionResponse,
  type APIInteractionResponseCallbackData,
  type APIMessageComponentInteraction,
  type APIModalSubmitInteraction,
  type APIRole,
  type ModalSubmitComponent,
} from "discord-api-types/v10";
import type { Gate } from "../db/schema";
import {
  adminPanel,
  categoriesScreen,
  categoryScreen,
  conditionsScreen,
  countScreen,
  deleteScreen,
  field,
  GATE_FLAGS,
  gateListScreen,
  gateModal,
  gateScreen,
  importModal,
  packsScreen,
  postScreen,
  PRACTICE,
  practiceLabel,
  type CategoryOption,
} from "../discord/admin-messages";
import { ephemeralReply, panelMessage, publicReply, sessionMessage, truncate, updateMessage } from "../discord/messages";
import { fetchRole, postMessage } from "../discord/rest";
import { UserFacingError } from "../errors";
import { categoryKey, sameCategory, withRule } from "../quiz/rules";
import { drawQuestionIds, InsufficientQuestionsError } from "../quiz/sampling";
import {
  createGate,
  deleteGate,
  findGateById,
  listGates,
  updateGate,
  type GateChanges,
  type GateProfile,
} from "../services/gates";
import { findCandidates, listCategories, listPacks } from "../services/packs";
import { startCategoryPreview, startGatePreview } from "../services/sessions";
import type { HandlerContext } from "./context";
import { importPack } from "./import";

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

const has = (permissions: bigint, bit: bigint) =>
  (permissions & PermissionFlagsBits.Administrator) !== 0n || (permissions & bit) === bit;

// ---- 操作者 ----------------------------------------------------------------

interface Admin {
  guildId: string;
  userId: string;
  permissions: bigint;
}

/** パネルは誰でも押せるため、すべての操作でここを通して権限を確認する。 */
function requireAdmin(
  interaction: APIApplicationCommandInteraction | APIMessageComponentInteraction | APIModalSubmitInteraction,
): Admin {
  if (!interaction.guild_id || !interaction.member) throw new UserFacingError("この操作はサーバー内でのみ使えます。");
  const permissions = BigInt(interaction.member.permissions);
  if (!has(permissions, PermissionFlagsBits.ManageGuild)) {
    throw new UserFacingError("この操作には「サーバー管理」権限が必要です。");
  }
  return { guildId: interaction.guild_id, userId: interaction.member.user.id, permissions };
}

function assertCanGrant(role: Pick<APIRole, "permissions">, admin: Admin): void {
  if (!has(admin.permissions, BigInt(role.permissions) & SENSITIVE_PERMISSIONS)) {
    throw new UserFacingError("自分が持っていない管理権限を含むロールのゲートは、作成・変更できません。");
  }
}

/** 強いロールのゲートを簡単な内容に変えて自分で合格する、という権限昇格を防ぐ。 */
async function assertCanChange(ctx: HandlerContext, admin: Admin, gate: Gate): Promise<void> {
  if (has(admin.permissions, PermissionFlagsBits.Administrator)) return;
  const role = await fetchRole(ctx.fetch, ctx.env.DISCORD_BOT_TOKEN, admin.guildId, gate.roleId);
  if (role) assertCanGrant(role, admin);
}

// ---- 共通処理 --------------------------------------------------------------

const gateNotFound = () => new UserFacingError("ゲートが見つかりません。削除された可能性があります。");

async function requireGate(ctx: HandlerContext, admin: Admin, id: string): Promise<Gate> {
  const gate = await findGateById(ctx.db, admin.guildId, id);
  if (!gate) throw gateNotFound();
  return gate;
}

async function changeGate(ctx: HandlerContext, admin: Admin, gate: Gate, changes: GateChanges): Promise<Gate> {
  await assertCanChange(ctx, admin, gate);
  const updated = await updateGate(ctx.db, admin.guildId, gate.id, changes, ctx.now());
  if (!updated) throw gateNotFound();
  return updated;
}

async function showGate(ctx: HandlerContext, gate: Gate, content = ""): Promise<APIInteractionResponseCallbackData> {
  let warning: string | null = null;
  try {
    drawQuestionIds(await findCandidates(ctx.db, gate.guildId, gate.rules), gate.rules);
  } catch (error) {
    if (!(error instanceof InsufficientQuestionsError)) throw error;
    warning = error.message;
  }
  return { content, ...gateScreen(gate, warning) };
}

/** 選べるカテゴリ。ゲートに設定済みのものは、問題がなくなっていても外せるよう先頭に含める。 */
async function categoryOptions(ctx: HandlerContext, admin: Admin, gate: Gate | null): Promise<CategoryOption[]> {
  const available = await listCategories(ctx.db, admin.guildId);
  const rules = gate?.rules ?? [];
  const chosen = rules.map((rule) => ({
    ...(available.find((c) => sameCategory(c, rule)) ?? {
      source: rule.source,
      category: rule.category,
      questionCount: 0,
      difficulties: [],
    }),
    selected: rule.count,
  }));
  const others = available.filter((c) => !rules.some((rule) => sameCategory(c, rule)));
  return Promise.all([...chosen, ...others].map(async (c) => ({ ...c, key: await categoryKey(c) })));
}

async function requireCategory(ctx: HandlerContext, admin: Admin, gate: Gate | null, key: string | undefined) {
  const category = (await categoryOptions(ctx, admin, gate)).find((c) => c.key === key);
  if (!category) throw new UserFacingError("カテゴリが見つかりません。クイズが更新された可能性があります。");
  return category;
}

function parseChoice(value: string | undefined, min: number, max: number): number {
  const number = value && /^\d{1,7}$/.test(value) ? Number(value) : NaN;
  if (!(number >= min && number <= max)) throw new UserFacingError("選択の内容が正しくありません。");
  return number;
}

// ---- /setup ----------------------------------------------------------------

export async function handleCommand(interaction: APIApplicationCommandInteraction): Promise<APIInteractionResponse> {
  if (interaction.data.type !== ApplicationCommandType.ChatInput || interaction.data.name !== "setup") {
    throw new UserFacingError("このコマンドは廃止されました。`/setup` で管理パネルを投稿してください。");
  }
  requireAdmin(interaction);
  return publicReply(adminPanel());
}

// ---- ボタン・ドロップダウン ------------------------------------------------

async function handlePost(
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
  gate: Gate,
): Promise<string> {
  if (interaction.data.component_type !== ComponentType.ChannelSelect) throw new UserFacingError("不明な操作です。");
  if (gate.rules.length === 0) throw new UserFacingError("先に出題内容を設定してください。");
  const channelId = interaction.data.values[0];
  const channel = channelId ? interaction.data.resolved.channels[channelId] : undefined;
  if (!channel) throw new UserFacingError("チャンネルを取得できませんでした。");
  // Bot の権限を借りて、本人が書き込めないチャンネルに投稿できないようにする
  if (!has(BigInt(channel.permissions), PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages)) {
    throw new UserFacingError("自分が書き込めないチャンネルには投稿できません。");
  }
  await postMessage(ctx.fetch, ctx.env.DISCORD_BOT_TOKEN, channel.id, panelMessage(gate));
  return `✅ <#${channel.id}> に開始パネルを投稿しました。`;
}

export async function handleAdminComponent(
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
): Promise<APIInteractionResponse> {
  const admin = requireAdmin(interaction);
  const [, action, id = "", extra] = interaction.data.custom_id.split(":");
  const values = "values" in interaction.data ? interaction.data.values : [];
  const [value] = values;
  // 常設パネルは書き換えず、本人だけに見える操作画面を新しく開く
  const isPrivate = ((interaction.message.flags ?? 0) & MessageFlags.Ephemeral) !== 0;
  const show = isPrivate ? updateMessage : ephemeralReply;
  const participant = { guildId: admin.guildId, userId: admin.userId };

  switch (action) {
    case "new":
      return gateModal();
    case "import":
      return importModal();
    case "packs":
      return show(packsScreen(await listPacks(ctx.db, admin.guildId)));
    case "categories":
      return show(categoriesScreen(await listCategories(ctx.db, admin.guildId)));
    case "gates":
      return show(gateListScreen(await listGates(ctx.db, admin.guildId), Number(id)));
    case "open":
      return show(await showGate(ctx, await requireGate(ctx, admin, value ?? "")));
  }

  if (id === PRACTICE) {
    switch (action) {
      case "rules":
        return show(categoryScreen(null, await categoryOptions(ctx, admin, null), Number(extra)));
      case "category":
        return show(countScreen(null, await requireCategory(ctx, admin, null, value)));
      case "count": {
        const category = await requireCategory(ctx, admin, null, extra);
        const rule = withRule([], category, parseChoice(value, 1, category.questionCount))[0]!;
        const session = await startCategoryPreview(ctx, participant, rule, practiceLabel(rule));
        return ephemeralReply(sessionMessage({ session, gate: null }));
      }
    }
    throw new UserFacingError("不明な操作です。");
  }

  const gate = await requireGate(ctx, admin, id);
  switch (action) {
    case "gate":
      return show(await showGate(ctx, gate));
    case "edit":
      return gateModal(gate);
    case "rules":
      return show(categoryScreen(gate, await categoryOptions(ctx, admin, gate), Number(extra)));
    case "category":
      return show(countScreen(gate, await requireCategory(ctx, admin, gate, value)));
    case "count": {
      const category = await requireCategory(ctx, admin, gate, extra);
      const count = parseChoice(value, 0, Math.max(category.questionCount, category.selected ?? 0));
      const updated = await changeGate(ctx, admin, gate, { rules: withRule(gate.rules, category, count) });
      return show(categoryScreen(updated, await categoryOptions(ctx, admin, updated)));
    }
    case "conditions":
      return show(conditionsScreen(gate));
    case "pass": {
      const changes: GateChanges =
        value === "all" ? { passType: "all" } : { passType: "percentage", passThreshold: parseChoice(value, 1, 100) };
      return show(conditionsScreen(await changeGate(ctx, admin, gate, changes)));
    }
    case "cooldown": {
      const cooldownSeconds = parseChoice(value, 0, 2_592_000);
      return show(conditionsScreen(await changeGate(ctx, admin, gate, { cooldownSeconds })));
    }
    case "flags": {
      const flags = Object.fromEntries(GATE_FLAGS.map(({ key }) => [key, (values as string[]).includes(key)]));
      return show(conditionsScreen(await changeGate(ctx, admin, gate, flags)));
    }
    case "post":
      return show(postScreen(gate));
    case "channel":
      return show(await showGate(ctx, gate, await handlePost(ctx, interaction, gate)));
    case "preview": {
      const session = await startGatePreview(ctx, participant, gate);
      return ephemeralReply(sessionMessage({ session, gate }));
    }
    case "delete":
      return show(deleteScreen(gate));
    case "confirm-delete": {
      await deleteGate(ctx.db, admin.guildId, gate.id);
      const content = `🗑 「${truncate(gate.title, 100)}」を削除しました。投稿済みのパネルは手動で削除してください。`;
      return show({ content, ...gateListScreen(await listGates(ctx.db, admin.guildId)) });
    }
  }
  throw new UserFacingError("不明な操作です。");
}

// ---- フォームの送信 --------------------------------------------------------

function readProfile(
  interaction: APIModalSubmitInteraction,
  fields: Map<string, ModalSubmitComponent>,
  admin: Admin,
): GateProfile {
  const text = (name: string) => {
    const component = fields.get(name);
    return component?.type === ComponentType.TextInput ? component.value.trim() : "";
  };
  const title = text(field.title);
  if (!title) throw new UserFacingError("タイトルを入力してください。");

  const selected = fields.get(field.role);
  const roleId = selected?.type === ComponentType.RoleSelect ? selected.values[0] : undefined;
  const role = roleId ? interaction.data.resolved?.roles?.[roleId] : undefined;
  if (!role) throw new UserFacingError("付与するロールを選択してください。");
  if (role.id === admin.guildId || role.managed) {
    throw new UserFacingError("@everyone や、連携サービスが管理するロールは指定できません。");
  }
  assertCanGrant(role, admin);
  return { title, description: text(field.description) || null, roleId: role.id };
}

export async function handleModal(
  ctx: HandlerContext,
  interaction: APIModalSubmitInteraction,
): Promise<APIInteractionResponse> {
  const admin = requireAdmin(interaction);
  const [namespace, action, id = ""] = interaction.data.custom_id.split(":");
  const fields = new Map(
    interaction.data.components.flatMap((c) =>
      c.type === ComponentType.Label ? [[c.component.custom_id, c.component] as const] : [],
    ),
  );
  if (namespace !== "admin") throw new UserFacingError("不明な操作です。");

  switch (action) {
    case "import": {
      const upload = fields.get(field.file);
      const fileId = upload?.type === ComponentType.FileUpload ? upload.values[0] : undefined;
      const attachment = fileId ? interaction.data.resolved?.attachments?.[fileId] : undefined;
      return importPack(ctx, { ...interaction, guild_id: admin.guildId }, attachment);
    }
    case "new": {
      const gate = await createGate(ctx.db, admin.guildId, readProfile(interaction, fields, admin), ctx.now());
      return ephemeralReply(await showGate(ctx, gate, "✅ 下書きを作成しました。続けて出題内容を設定してください。"));
    }
    case "edit": {
      const profile = readProfile(interaction, fields, admin);
      const gate = await changeGate(ctx, admin, await requireGate(ctx, admin, id), profile);
      return updateMessage(await showGate(ctx, gate, "✅ 基本設定を保存しました。投稿済みのパネルの表示は、投稿し直すまで変わりません。"));
    }
  }
  throw new UserFacingError("不明な操作です。");
}
