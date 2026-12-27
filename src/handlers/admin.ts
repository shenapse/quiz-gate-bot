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
  packScreen,
  logsScreen,
  packsScreen,
  postScreen,
  PRACTICE,
  practiceLabel,
  type CategoryOption,
} from "../discord/admin-messages";
import { ephemeralReply, infoEmbed, panelMessage, publicReply, sessionMessage, truncate, updateMessage } from "../discord/messages";
import { fetchRole, fetchRoleSetup, postMessage, PostUnconfirmedError } from "../discord/rest";
import { diagnoseRole, formatRoleIssues } from "../discord/role-diagnosis";
import { isDangerousRole } from "../discord/role-permissions";
import { UNKNOWN_ACTION, UserFacingError } from "../errors";
import { categoryKey, sameCategory, withRule } from "../quiz/rules";
import { drawQuestionIds, InsufficientQuestionsError } from "../quiz/sampling";
import {
  claimPanelPost,
  createGate,
  deleteGate,
  findGateById,
  listGates,
  releasePanelPost,
  updateGate,
  type GateChanges,
  type GateProfile,
} from "../services/gates";
import { findCandidates, listCategories, listPacks, requireGuildPack } from "../services/packs";
import { getLogSettings, updateLogSettings } from "../services/settings";
import { startCategoryPreview, startGatePreview } from "../services/sessions";
import type { HandlerContext } from "./context";
import { defer } from "./defer";
import { importPack } from "./import";
import { confirmPackDelete, downloadPack, removePack } from "./pack";
import { canGrant, has, type Admin } from "./permissions";

// ---- 操作者 ----------------------------------------------------------------

/** パネルは誰でも押せるため、すべての操作でここを通して権限を確認する。 */
function requireAdmin(
  interaction: APIApplicationCommandInteraction | APIMessageComponentInteraction | APIModalSubmitInteraction,
): Admin {
  if (!interaction.guild_id || !interaction.member) throw new UserFacingError("This can only be used in a server.");
  const permissions = BigInt(interaction.member.permissions);
  if (!has(permissions, PermissionFlagsBits.ManageGuild)) {
    throw new UserFacingError("You need the Manage Server permission to do this.");
  }
  return { guildId: interaction.guild_id, userId: interaction.member.user.id, permissions };
}

function assertCanGrant(role: Pick<APIRole, "permissions">, admin: Admin): void {
  if (isDangerousRole(role)) {
    throw new UserFacingError(
      "A quiz cannot give out a role with admin or moderation permissions, such as Administrator or Manage Roles. Choose another role under **Title & role**, or remove those permissions from the role.",
    );
  }
  if (!canGrant(role, admin)) {
    throw new UserFacingError("You cannot create or change a gate whose role has admin permissions that you do not have.");
  }
}

// ---- 共通処理 --------------------------------------------------------------

const gateNotFound = () => new UserFacingError("Gate not found. It may have been deleted.");

async function requireGate(ctx: HandlerContext, admin: Admin, id: string): Promise<Gate> {
  const gate = await findGateById(ctx.db, admin.guildId, id);
  if (!gate) throw gateNotFound();
  return gate;
}

async function changeGate(ctx: HandlerContext, admin: Admin, gate: Gate, changes: GateChanges): Promise<Gate> {
  // 強いロールのゲートを簡単な内容に変えて合格する権限昇格を防ぐ。
  // 変更後のロールで判断し、危険なロールのゲートを安全なロールに直すことはできるようにする
  const role = await fetchRole(ctx, admin.guildId, changes.roleId ?? gate.roleId);
  if (role) assertCanGrant(role, admin);
  const updated = await updateGate(ctx.db, gate, changes, ctx.now());
  if (!updated) throw new UserFacingError("The gate was changed or deleted by someone else, so your change was not saved. Please try again.");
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
  if (!category) throw new UserFacingError("Category not found. The quiz may have been updated.");
  return category;
}

function parseChoice(value: string | undefined, min: number, max: number): number {
  const number = value && /^\d{1,7}$/.test(value) ? Number(value) : NaN;
  if (!(number >= min && number <= max)) throw new UserFacingError("That selection is not valid.");
  return number;
}

// ---- /setup ----------------------------------------------------------------

export async function handleCommand(interaction: APIApplicationCommandInteraction): Promise<APIInteractionResponse> {
  if (interaction.data.type !== ApplicationCommandType.ChatInput || interaction.data.name !== "setup") {
    throw new UserFacingError("This command has been removed. Use `/setup` to post the admin panel.");
  }
  requireAdmin(interaction);
  return publicReply(adminPanel());
}

// ---- ボタン・ドロップダウン ------------------------------------------------

function requireWritableChannel(interaction: APIMessageComponentInteraction): string {
  if (interaction.data.component_type !== ComponentType.ChannelSelect) throw new UserFacingError(UNKNOWN_ACTION);
  const channelId = interaction.data.values[0];
  const channel = channelId ? interaction.data.resolved.channels[channelId] : undefined;
  if (!channel) throw new UserFacingError("Could not get the channel.");
  // Bot の権限を借りて、本人が書き込めないチャンネルに投稿できないようにする
  if (!has(BigInt(channel.permissions), PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages)) {
    throw new UserFacingError("You cannot post to a channel you cannot write in.");
  }
  return channel.id;
}

/** 合格者がロールを受け取れないパネルを公開しないよう、投稿の直前に確認する。 */
async function assertRoleDeliverable(ctx: HandlerContext, gate: Gate): Promise<void> {
  let setup;
  try {
    setup = await fetchRoleSetup(ctx, gate.guildId);
  } catch (error) {
    ctx.report({ title: "Role setup check failed", cause: error });
    throw new UserFacingError(
      "Could not check whether the bot can give out the role, so the start panel was not posted. Please wait a moment and try again.",
    );
  }
  const issues = diagnoseRole(setup, gate.roleId);
  if (issues.length === 0) return;
  ctx.report({
    title: truncate(`Start panel not posted: ${gate.title}`, 200),
    cause: issues.map((issue) => issue.problem).join("\n"),
  });
  throw new UserFacingError(
    `The start panel was not posted, because members who pass could not receive the role.\n${formatRoleIssues(issues)}\n\nThen choose **Post start panel** again.`,
  );
}

async function handlePost(
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
  gate: Gate,
): Promise<string> {
  if (gate.rules.length === 0) throw new UserFacingError("Set up **Questions** first.");
  const channelId = requireWritableChannel(interaction);
  await assertRoleDeliverable(ctx, gate);
  // 確認したロールと投稿する内容が食い違わないようにする
  if ((await findGateById(ctx.db, gate.guildId, gate.id))?.revision !== gate.revision) {
    throw new UserFacingError("The gate was changed or deleted by someone else, so the start panel was not posted. Please try again.");
  }

  const claimedAt = ctx.now();
  if (!(await claimPanelPost(ctx.db, gate.id, channelId, claimedAt))) {
    throw new UserFacingError(
      `A start panel for this gate was just posted in <#${channelId}>, or is being posted now. Check the channel before posting another one, and wait 30 seconds.`,
    );
  }
  try {
    await postMessage(ctx, channelId, panelMessage(gate));
  } catch (error) {
    // 投稿されたか分からないときは記録を残し、すぐに二重に投稿できないようにする
    if (!(error instanceof PostUnconfirmedError)) await releasePanelPost(ctx.db, gate.id, channelId, claimedAt);
    throw error;
  }
  return `✅ Posted the start panel in <#${channelId}>.`;
}

/** 選択を外すと、ログの投稿をやめる。 */
async function handleLogChannel(ctx: HandlerContext, interaction: APIMessageComponentInteraction, admin: Admin) {
  const cleared = "values" in interaction.data && interaction.data.values.length === 0;
  const logChannelId = cleared ? null : requireWritableChannel(interaction);
  // エラーが起きてから投稿できないと気付くことがないよう、保存前に投稿して確かめる
  if (logChannelId) await postMessage(ctx, logChannelId, infoEmbed("Error log", "✅ Quiz bot errors will be logged in this channel."));
  return logsScreen(await updateLogSettings(ctx.db, admin.guildId, { logChannelId }, ctx.now()));
}

/** 選択を外すと、メンションをやめる。 */
async function handleAlertRole(ctx: HandlerContext, interaction: APIMessageComponentInteraction, admin: Admin) {
  if (interaction.data.component_type !== ComponentType.RoleSelect) throw new UserFacingError(UNKNOWN_ACTION);
  const alertRoleId = interaction.data.values[0] ?? null;
  if (alertRoleId === admin.guildId) throw new UserFacingError("You cannot choose @everyone.");
  const role = alertRoleId ? interaction.data.resolved.roles[alertRoleId] : undefined;
  if (alertRoleId && !role) throw new UserFacingError("Could not get the role.");
  const settings = await updateLogSettings(ctx.db, admin.guildId, { alertRoleId }, ctx.now());
  return logsScreen(settings, role?.mentionable === false);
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
  // Discord API を呼ぶ操作は、再試行を含めると応答期限を超えうる
  const showLater = (task: () => Promise<APIInteractionResponseCallbackData>) =>
    defer(ctx, interaction, isPrivate ? "update" : "reply", task);
  const participant = { guildId: admin.guildId, userId: admin.userId };

  switch (action) {
    case "new":
      return gateModal();
    case "import":
      return importModal();
    case "packs":
      return show(packsScreen(await listPacks(ctx.db, admin.guildId), Number(id)));
    case "open-pack":
      return show(packScreen(await requireGuildPack(ctx.db, admin.guildId, value ?? "")));
    case "pack":
      return show(packScreen(await requireGuildPack(ctx.db, admin.guildId, id)));
    case "download":
      return downloadPack(ctx, interaction, await requireGuildPack(ctx.db, admin.guildId, id));
    case "delete-pack":
      return show(await confirmPackDelete(ctx, await requireGuildPack(ctx.db, admin.guildId, id)));
    case "confirm-delete-pack":
      return showLater(async () => removePack(ctx, admin, await requireGuildPack(ctx.db, admin.guildId, id)));
    case "categories":
      return show(categoriesScreen(await listCategories(ctx.db, admin.guildId)));
    case "gates":
      return show(gateListScreen(await listGates(ctx.db, admin.guildId), Number(id)));
    case "logs":
      return show(logsScreen(await getLogSettings(ctx.db, admin.guildId)));
    case "log-channel":
      return showLater(() => handleLogChannel(ctx, interaction, admin));
    case "alert-role":
      return show(await handleAlertRole(ctx, interaction, admin));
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
    throw new UserFacingError(UNKNOWN_ACTION);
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
      const rules = withRule(gate.rules, category, count);
      return showLater(async () => {
        const updated = await changeGate(ctx, admin, gate, { rules });
        return categoryScreen(updated, await categoryOptions(ctx, admin, updated));
      });
    }
    case "conditions":
      return show(conditionsScreen(gate));
    case "pass": {
      const changes: GateChanges =
        value === "all" ? { passType: "all" } : { passType: "percentage", passThreshold: parseChoice(value, 1, 100) };
      return showLater(async () => conditionsScreen(await changeGate(ctx, admin, gate, changes)));
    }
    case "cooldown": {
      const cooldownSeconds = parseChoice(value, 0, 2_592_000);
      return showLater(async () => conditionsScreen(await changeGate(ctx, admin, gate, { cooldownSeconds })));
    }
    case "flags": {
      const flags = Object.fromEntries(GATE_FLAGS.map(({ key }) => [key, (values as string[]).includes(key)]));
      return showLater(async () => conditionsScreen(await changeGate(ctx, admin, gate, flags)));
    }
    case "post":
      return show(postScreen(gate));
    case "channel":
      return showLater(async () => showGate(ctx, gate, await handlePost(ctx, interaction, gate)));
    case "preview": {
      const session = await startGatePreview(ctx, participant, gate);
      return ephemeralReply(sessionMessage({ session, gate }));
    }
    case "delete":
      return show(deleteScreen(gate));
    case "confirm-delete": {
      await deleteGate(ctx.db, admin.guildId, gate.id);
      const content = `🗑 Deleted "${truncate(gate.title, 100)}". Please remove any posted start panels manually.`;
      return show({ content, ...gateListScreen(await listGates(ctx.db, admin.guildId)) });
    }
  }
  throw new UserFacingError(UNKNOWN_ACTION);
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
  if (!title) throw new UserFacingError("Enter a title.");

  const selected = fields.get(field.role);
  const roleId = selected?.type === ComponentType.RoleSelect ? selected.values[0] : undefined;
  const role = roleId ? interaction.data.resolved?.roles?.[roleId] : undefined;
  if (!role) throw new UserFacingError("Select a role to grant.");
  if (role.id === admin.guildId || role.managed) {
    throw new UserFacingError("You cannot choose @everyone or a role managed by an integration.");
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
  if (namespace !== "admin") throw new UserFacingError(UNKNOWN_ACTION);

  switch (action) {
    case "import": {
      const upload = fields.get(field.file);
      const fileId = upload?.type === ComponentType.FileUpload ? upload.values[0] : undefined;
      const attachment = fileId ? interaction.data.resolved?.attachments?.[fileId] : undefined;
      return importPack(ctx, interaction, admin, attachment);
    }
    case "new": {
      const gate = await createGate(ctx.db, admin.guildId, readProfile(interaction, fields, admin), ctx.now());
      return ephemeralReply(await showGate(ctx, gate, "✅ Draft created. Next, set up the questions."));
    }
    case "edit": {
      const profile = readProfile(interaction, fields, admin);
      const current = await requireGate(ctx, admin, id);
      return defer(ctx, interaction, "update", async () => {
        const gate = await changeGate(ctx, admin, current, profile);
        return showGate(ctx, gate, "✅ Saved. Anyone partway through this quiz will have to start over. Start panels already posted will not change until you post them again.");
      });
    }
  }
  throw new UserFacingError(UNKNOWN_ACTION);
}
