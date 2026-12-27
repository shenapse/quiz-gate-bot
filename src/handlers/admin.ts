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
  type ModalSubmitComponent,
} from "discord-api-types/v10";
import type { Gate } from "../db/schema";
import { describeGate, describeGateChanges, describeLogSettings } from "../discord/activity-messages";
import {
  adminPanel,
  categoriesScreen,
  categoryScreen,
  conditionsScreen,
  countScreen,
  deleteScreen,
  FAIL_ACTIONS,
  failActionScreen,
  field,
  GATE_FLAGS,
  gateListScreen,
  gateModal,
  gateScreen,
  importModal,
  LOG_CHANNELS,
  packScreen,
  logsScreen,
  packsScreen,
  PASS_INPUTS,
  passModal,
  passScreen,
  postScreen,
  PRACTICE,
  practiceLabel,
  reviewScreen,
  SETUP_STEPS,
  TIME_LIMIT_PRESETS,
  timeLimitScreen,
  unreachablePass,
  type CategoryOption,
  type Flow,
  type LogChannel,
  type PassInput,
  type SetupStep,
} from "../discord/admin-messages";
import { ephemeralReply, infoEmbed, panelMessage, publicReply, sessionMessage, truncate, updateMessage } from "../discord/messages";
import { fetchRoleSetup, postMessage, PostUnconfirmedError } from "../discord/rest";
import { diagnoseRoles, formatRoleIssues } from "../discord/role-diagnosis";
import { UNKNOWN_ACTION, UserFacingError } from "../errors";
import { categoryKey, MAX_QUESTIONS_PER_SESSION, sameCategory, withRule } from "../quiz/rules";
import { drawQuestionIds, InsufficientQuestionsError } from "../quiz/sampling";
import {
  allowCleanup,
  cancelOrphan,
  claimPanelPost,
  createGate,
  deleteGate,
  findGateById,
  hasUnrecordedPost,
  listGates,
  pauseGate,
  releasePanelPost,
  resumeGate,
  updateGate,
  type GateChanges,
  type GateProfile,
} from "../services/gates";
import { findCandidates, listCategories, listPacks, requireGuildPack } from "../services/packs";
import {
  failRolesOf,
  gateRoles,
  MAX_FAIL_ROLES,
  MAX_GRANT_ROLES,
  MAX_REMOVE_ROLES,
  targetsOf,
  toFailColumns,
  toRoleColumns,
} from "../services/roles";
import { getLogSettings, updateLogSettings, type LogSettings } from "../services/settings";
import { startCategoryPreview, startGatePreview } from "../services/sessions";
import { askClearCooldown, clearCooldown, readMember, showMember, showStats } from "./attempts";
import type { HandlerContext } from "./context";
import { defer } from "./defer";
import { diagnoseGate, diagnoseGates } from "./diagnostics";
import { importPack } from "./import";
import { cancelPackChange, confirmPackChange, downloadPack, requestPackDelete } from "./pack";
import { countGatePanels, countOldPanels, syncAndDescribe, trackPostedPanel } from "./panels";
import {
  assertAdministrator,
  assertAuthority,
  assertCanAccessQuestions,
  assertCanChangeGate,
  assertCanChooseRemovals,
  assertCanGrant,
  assertCanManageGate,
  assertCanRemove,
  assertManager,
  assertModerationAuthority,
  has,
  isAdministrator,
  type Admin,
} from "./permissions";

// ---- 操作者 ----------------------------------------------------------------

/** パネルは誰でも押せるため、すべての操作でここを通して権限を確認する。 */
function requireAdmin(
  interaction: APIApplicationCommandInteraction | APIMessageComponentInteraction | APIModalSubmitInteraction,
): Admin {
  if (!interaction.guild_id || !interaction.member) throw new UserFacingError("This can only be used in a server.");
  const permissions = BigInt(interaction.member.permissions);
  assertManager(permissions);
  return { guildId: interaction.guild_id, userId: interaction.member.user.id, permissions };
}

// ---- 共通処理 --------------------------------------------------------------

async function requireGate(ctx: HandlerContext, admin: Admin, id: string): Promise<Gate> {
  const gate = await findGateById(ctx.db, admin.guildId, id);
  if (!gate) throw new UserFacingError("Gate not found. It may have been deleted.");
  return gate;
}

/** ゲートの設定を保存し、投稿済みの開始パネルに反映する。`notice` は反映の結果の説明。 */
async function changeGate(
  ctx: HandlerContext,
  admin: Admin,
  gate: Gate,
  changes: GateChanges,
): Promise<{ gate: Gate; notice: string }> {
  const after = { ...gate, ...changes };
  const next = targetsOf(after);
  // 必要なロールを合格後に外すことはできるが、付与するロールにはできない
  if (after.requiredRoleId && next.grant.includes(after.requiredRoleId)) {
    throw new UserFacingError("The role to grant and the role required to take the quiz must be different. Otherwise, nobody could earn the role.");
  }
  // 編集のフォームで付与するロールを変えたときも確認する
  if (failRolesOf(after).some((id) => next.grant.includes(id))) {
    throw new UserFacingError("A role cannot be given both for passing and for not passing. Choose different roles under **Title & roles** and **Quiz settings** → **On failure**.");
  }
  // 強いロールのゲートを簡単な内容に変えて合格する権限昇格を防ぐ
  await assertCanChangeGate(ctx, admin, gate, after);
  // 解説を表示するゲートは正解を見せるため、プレビューと同じ条件にする
  const showExplanations = changes.showExplanations ?? gate.showExplanations;
  if (showExplanations && (changes.rules || !gate.showExplanations)) {
    await assertCanAccessQuestions(ctx, admin, await findCandidates(ctx.db, admin.guildId, changes.rules ?? gate.rules));
  }
  const updated = await updateGate(ctx.db, gate, changes, ctx.now());
  if (!updated) throw new UserFacingError("The gate was changed or deleted by someone else, so your change was not saved. Please try again.");
  ctx.activity.admin({ title: "Gate changed", gate: updated, details: describeGateChanges(gate, updated) });
  const notice = await syncAndDescribe(ctx, { guildId: admin.guildId, gateId: updated.id });
  return { gate: await latestGate(ctx, updated), notice };
}

/** パネルの更新で停止したことなど、処理の間の変更を画面に反映する。削除されていれば、読み込み済みのものを返す */
const latestGate = async (ctx: HandlerContext, gate: Gate): Promise<Gate> => (await findGateById(ctx.db, gate.guildId, gate.id)) ?? gate;

/** 停止は、危険なロールのゲートでもできるようにする。再開は配布を始める操作のため、設定の変更と同じ条件にする。 */
async function setPaused(ctx: HandlerContext, admin: Admin, gate: Gate, paused: boolean): Promise<APIInteractionResponseCallbackData> {
  await (paused ? assertCanManageGate(ctx, admin, gate) : assertCanChangeGate(ctx, admin, gate));
  // 古い画面のボタンでは、パネルのないゲートの自動の停止を解除しない
  if (!paused && gate.orphanedAt) {
    throw new UserFacingError("This gate is stopped because its start panels were deleted. Open it again under **Manage gates**, then use **Post start panel** or **Cancel deletion**.");
  }
  const result = paused ? await pauseGate(ctx.db, gate, ctx.now()) : await resumeGate(ctx.db, gate);
  if (!result) {
    throw new UserFacingError(
      `The gate was changed or deleted by someone else, so it was not ${paused ? "paused" : "resumed"}. Please try again.`,
    );
  }
  if (result.changed) ctx.activity.admin({ title: paused ? "Gate paused" : "Gate resumed", gate: result.gate });
  const notice = await syncAndDescribe(ctx, { guildId: admin.guildId, gateId: gate.id });
  return showGate(ctx, await latestGate(ctx, result.gate), `${paused ? "⏸ Paused." : "▶️ Resumed. Members can start the quiz again."}\n${notice}`.trim());
}

/**
 * 自動削除の予約の取り消しと、対象にするかの変更。
 * 受付は自動で停止する前の状態に戻るだけで、手動の停止は解除しないため、再開ではなく停止や削除と同じ条件にする。
 */
async function changeCleanup(
  ctx: HandlerContext,
  admin: Admin,
  gate: Gate,
  action: "cancel-cleanup" | "keep" | "allow-cleanup",
): Promise<APIInteractionResponseCallbackData> {
  await assertCanManageGate(ctx, admin, gate);
  if (action === "cancel-cleanup" && !gate.orphanedAt) return showGate(ctx, gate, "No deletion is scheduled for this gate.");
  const updated = action === "allow-cleanup" ? await allowCleanup(ctx.db, gate, ctx.now()) : await cancelOrphan(ctx.db, gate, action === "keep");
  if (!updated) throw new UserFacingError("The gate was changed or deleted by someone else, so nothing was done. Please try again.");
  const reopened = gate.orphanedAt && !updated.orphanedAt ? " New attempts are no longer stopped, but members need a start panel to take the quiz." : "";
  const [title, content] = {
    "cancel-cleanup": ["Automatic gate deletion canceled", `✅ The deletion was canceled.${reopened}`],
    keep: ["Gate kept", `📌 This gate will not be stopped or deleted automatically, even without start panels.${reopened}`],
    "allow-cleanup": [
      "Automatic gate cleanup turned on",
      "✅ If all of its recorded start panels are deleted, this gate will be stopped, and deleted after 30 days. If a start panel is not on record, press **Start quiz** on it so that the bot knows about it.",
    ],
  }[action] as [string, string];
  ctx.activity.admin({ title, gate: updated });
  return showGate(ctx, updated, content);
}

/** 選択を外すと、誰でも受験できるようにする。 */
function readRequiredRole(interaction: APIMessageComponentInteraction, admin: Admin): string | null {
  if (interaction.data.component_type !== ComponentType.RoleSelect) throw new UserFacingError(UNKNOWN_ACTION);
  const [roleId] = interaction.data.values;
  if (!roleId) return null;
  if (roleId === admin.guildId) throw new UserFacingError("You cannot choose @everyone. To let everyone take the quiz, clear the selection.");
  if (!interaction.data.resolved.roles[roleId]) throw new UserFacingError("Could not get the role.");
  return roleId;
}

/** 選んだロールを、不合格時に付与する設定。選択をすべて外すと何もしない設定に戻し、ロール以外の動作は変えない */
function readFailRoles(interaction: APIMessageComponentInteraction, gate: Gate): GateChanges | null {
  if (interaction.data.component_type !== ComponentType.RoleSelect) throw new UserFacingError(UNKNOWN_ACTION);
  const ids = interaction.data.values;
  if (ids.length > MAX_FAIL_ROLES || new Set(ids).size !== ids.length) {
    throw new UserFacingError(`Choose up to ${MAX_FAIL_ROLES} different roles.`);
  }
  return ids.length === 0 && gate.failAction !== "role" ? null : toFailColumns("role", ids);
}

async function showGateList(ctx: HandlerContext, admin: Admin, page = 0): Promise<APIInteractionResponseCallbackData> {
  const [gates, oldPanels] = await Promise.all([listGates(ctx.db, admin.guildId), countOldPanels(ctx, admin.guildId)]);
  return gateListScreen(gates, oldPanels, page);
}

/** 問題が足りず出題できないときの説明。足りていれば null */
async function shortageOf(ctx: HandlerContext, gate: Gate): Promise<string | null> {
  try {
    drawQuestionIds(await findCandidates(ctx.db, gate.guildId, gate.rules), gate.rules);
    return null;
  } catch (error) {
    if (!(error instanceof InsufficientQuestionsError)) throw error;
    return error.message;
  }
}

async function showGate(ctx: HandlerContext, gate: Gate, content = ""): Promise<APIInteractionResponseCallbackData> {
  const warning = await shortageOf(ctx, gate);
  const [panels, unrecorded] = await Promise.all([countGatePanels(ctx, gate), hasUnrecordedPost(ctx.db, gate.id)]);
  return { content, ...gateScreen(gate, warning, { ...panels, unrecorded }) };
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

/** 作成中の画面。出題内容が空のうちは先へ進めず、古い画面のボタンからでも Questions を表示する */
async function showStep(ctx: HandlerContext, admin: Admin, gate: Gate, step: SetupStep, content = ""): Promise<APIInteractionResponseCallbackData> {
  switch (gate.rules.length === 0 ? "rules" : step) {
    case "rules":
      return { content, ...categoryScreen(gate, await categoryOptions(ctx, admin, gate), 0, "setup") };
    case "conditions":
      return { content, ...conditionsScreen(gate, "setup") };
    case "review":
      return { content, ...reviewScreen(gate, await shortageOf(ctx, gate)) };
  }
}

function readStep(value: string | undefined): SetupStep {
  const step = SETUP_STEPS.find((step) => step === value);
  if (!step) throw new UserFacingError(UNKNOWN_ACTION);
  return step;
}

/** 作成中の操作か。作成中なら、続く画面も作成中のものにする */
const flowOf = (namespace: string | undefined): Flow => (namespace === "setup" ? "setup" : "admin");

async function requireCategory(ctx: HandlerContext, admin: Admin, gate: Gate | null, key: string | undefined) {
  const category = (await categoryOptions(ctx, admin, gate)).find((c) => c.key === key);
  if (!category) throw new UserFacingError("Category not found. The quiz may have been updated.");
  return category;
}

function parseChoice(value: string | undefined, min: number, max: number, message = "That selection is not valid."): number {
  const number = value && /^\d{1,7}$/.test(value) ? Number(value) : NaN;
  if (!(number >= min && number <= max)) throw new UserFacingError(message);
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

/** 操作者の権限と、合格者がロールを受け取れ、不合格時の動作もできることを、投稿の直前に確認する。 */
async function assertCanPost(ctx: HandlerContext, admin: Admin, gate: Gate): Promise<void> {
  assertModerationAuthority(gate, admin);
  let setup;
  try {
    setup = await fetchRoleSetup(ctx, gate.guildId);
  } catch (error) {
    ctx.report({ title: "Role setup check failed", cause: error });
    throw new UserFacingError(
      "Could not check whether the bot can give out the role, so the start panel was not posted. Please wait a moment and try again.",
    );
  }
  const targets = gateRoles(gate);
  for (const role of setup.roles) if (targets.includes(role.id)) assertAuthority(role, admin);
  const issues = diagnoseRoles(setup, targetsOf(gate), gate.requiredRoleId, gate);
  if (issues.length === 0) return;
  ctx.report({
    title: truncate(`Start panel not posted: ${gate.title}`, 200),
    cause: issues.map((issue) => issue.problem).join("\n"),
  });
  throw new UserFacingError(
    `The start panel was not posted, because members could not take the quiz or receive the role${gate.failAction === "none" ? "" : ", or the action on failure would not work"}.\n${formatRoleIssues(issues)}\n\nThen choose **Post start panel** again.`,
  );
}

async function handlePost(
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
  admin: Admin,
  gate: Gate,
): Promise<string> {
  if (gate.rules.length === 0) throw new UserFacingError("Set up **Questions** first.");
  const unreachable = unreachablePass(gate);
  if (unreachable) throw new UserFacingError(`The start panel was not posted. ${unreachable.problem}\n→ ${unreachable.fix}`);
  const channelId = requireWritableChannel(interaction);
  await assertCanPost(ctx, admin, gate);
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
  let messageId: string | null;
  try {
    messageId = await postMessage(ctx, channelId, panelMessage(gate));
  } catch (error) {
    // 投稿されたか分からないときは記録を残し、すぐに二重に投稿できないようにする
    if (!(error instanceof PostUnconfirmedError)) await releasePanelPost(ctx.db, gate.id, channelId, claimedAt);
    throw error;
  }
  ctx.activity.admin({ title: "Start panel posted", gate, details: [`Channel: <#${channelId}>`] });
  return `✅ Posted the start panel in <#${channelId}>.${await trackPostedPanel(ctx, gate, channelId, messageId)}`;
}

/** ログの設定を保存し、変わった内容を管理操作のログに残す。 */
async function saveLogSettings(ctx: HandlerContext, admin: Admin, changes: Partial<LogSettings>): Promise<LogSettings> {
  const { before, after } = await updateLogSettings(ctx.db, admin.guildId, changes, ctx.now());
  const details = describeLogSettings(before, after);
  if (details.length > 0) {
    // 管理操作のログの変更や解除は、それまでのチャンネルを見ている人にも分かるようにする
    ctx.activity.admin({ title: "Log settings changed", details }, [before.adminLogChannelId, after.adminLogChannelId]);
  }
  return after;
}

/** 選択を外すと、そのログの投稿をやめる。 */
async function handleLogChannel(
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
  admin: Admin,
  { key, name, contents, administratorOnly }: LogChannel,
) {
  if (administratorOnly) assertAdministrator(admin);
  const cleared = "values" in interaction.data && interaction.data.values.length === 0;
  const channelId = cleared ? null : requireWritableChannel(interaction);
  // 記録するときになって投稿できないと気付くことがないよう、保存前に投稿して確かめる
  if (channelId) {
    await postMessage(
      ctx,
      channelId,
      infoEmbed(name, `✅ This channel can be used for this log.\n${contents}\n\n🔒 A staff-only channel is recommended.`),
    );
  }
  return logsScreen(await saveLogSettings(ctx, admin, { [key]: channelId }), isAdministrator(admin));
}

/** 選択を外すと、メンションをやめる。 */
async function handleAlertRole(ctx: HandlerContext, interaction: APIMessageComponentInteraction, admin: Admin) {
  if (interaction.data.component_type !== ComponentType.RoleSelect) throw new UserFacingError(UNKNOWN_ACTION);
  const alertRoleId = interaction.data.values[0] ?? null;
  if (alertRoleId === admin.guildId) throw new UserFacingError("You cannot choose @everyone.");
  const role = alertRoleId ? interaction.data.resolved.roles[alertRoleId] : undefined;
  if (alertRoleId && !role) throw new UserFacingError("Could not get the role.");
  return logsScreen(await saveLogSettings(ctx, admin, { alertRoleId }), isAdministrator(admin), role?.mentionable === false);
}

export async function handleAdminComponent(
  ctx: HandlerContext,
  interaction: APIMessageComponentInteraction,
): Promise<APIInteractionResponse> {
  const admin = requireAdmin(interaction);
  const [namespace, action, id = "", extra, position] = interaction.data.custom_id.split(":");
  const flow = flowOf(namespace);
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
      return downloadPack(ctx, interaction, admin, await requireGuildPack(ctx.db, admin.guildId, id));
    case "delete-pack":
    // 旧バージョンの確認の画面のボタン。影響が古いことがあるため、確認からやり直す
    case "confirm-delete-pack":
      return showLater(() => requestPackDelete(ctx, admin, id));
    case "confirm-pack":
      return showLater(() => confirmPackChange(ctx, admin, id));
    case "cancel-pack":
      return show(await cancelPackChange(ctx, admin, id));
    case "categories":
      return show(categoriesScreen(await listCategories(ctx.db, admin.guildId)));
    case "gates":
      return show(await showGateList(ctx, admin, Number(id)));
    case "close-old":
      return showLater(async () => {
        const content = await syncAndDescribe(ctx, { guildId: admin.guildId, gateId: null }, true);
        return { content, ...(await showGateList(ctx, admin)) };
      });
    case "diagnostics":
      return showLater(() => diagnoseGates(ctx, admin.guildId, Number(id)));
    case "open-diagnosis": {
      const selected = await requireGate(ctx, admin, value ?? "");
      return showLater(() => diagnoseGate(ctx, selected, Number(id)));
    }
    case "logs":
      return show(logsScreen(await getLogSettings(ctx.db, admin.guildId), isAdministrator(admin)));
    case "log-channel":
    case "attempt-log-channel":
    case "admin-log-channel":
      return showLater(() => handleLogChannel(ctx, interaction, admin, LOG_CHANNELS[action]));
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
        return defer(ctx, interaction, "reply", async () => {
          await assertCanAccessQuestions(ctx, admin, await findCandidates(ctx.db, admin.guildId, [rule]));
          const session = await startCategoryPreview(ctx, participant, rule, practiceLabel(rule));
          return sessionMessage({ session, gate: null });
        });
      }
    }
    throw new UserFacingError(UNKNOWN_ACTION);
  }

  const gate = await requireGate(ctx, admin, id);
  const changeCondition = (changes: GateChanges, screen = conditionsScreen) =>
    showLater(async () => {
      const { gate: updated, notice } = await changeGate(ctx, admin, gate, changes);
      return { content: notice, ...screen(updated, flow) };
    });
  switch (action) {
    case "gate":
      return show(await showGate(ctx, gate));
    case "diagnose":
      return showLater(() => diagnoseGate(ctx, gate, Number(extra)));
    case "edit":
      return gateModal(gate, flow === "setup" ? readStep(extra) : undefined);
    case "rules":
      return show(categoryScreen(gate, await categoryOptions(ctx, admin, gate), Number(extra), flow));
    case "category":
      return show(countScreen(gate, await requireCategory(ctx, admin, gate, value), flow));
    case "count": {
      const category = await requireCategory(ctx, admin, gate, extra);
      const count = parseChoice(value, 0, Math.max(category.questionCount, category.selected ?? 0));
      const rules = withRule(gate.rules, category, count);
      return showLater(async () => {
        const { gate: updated, notice } = await changeGate(ctx, admin, gate, { rules });
        return { content: notice, ...categoryScreen(updated, await categoryOptions(ctx, admin, updated), 0, flow) };
      });
    }
    case "conditions":
      return show(flow === "setup" ? await showStep(ctx, admin, gate, "conditions") : conditionsScreen(gate));
    case "review":
      return show(await showStep(ctx, admin, gate, "review"));
    case "pass": {
      const changes: GateChanges =
        value === "all" ? { passType: "all" } : { passType: "percentage", passThreshold: parseChoice(value, 1, 100) };
      return changeCondition(changes, passScreen);
    }
    case "pass-count":
      return changeCondition({ passType: "count", passThreshold: parseChoice(value, 1, MAX_QUESTIONS_PER_SESSION) }, passScreen);
    case "pass-screen":
      return show(passScreen(gate, flow));
    case "enter-percentage":
      return passModal(gate, "percentage", flow);
    case "enter-count":
      return passModal(gate, "count", flow);
    case "cooldown":
      return changeCondition({ cooldownSeconds: parseChoice(value, 0, 2_592_000) });
    case "time-limit":
      return show(timeLimitScreen(gate, flow));
    case "set-time-limit": {
      const seconds = TIME_LIMIT_PRESETS.find((preset) => String(preset) === value);
      if (seconds === undefined) throw new UserFacingError("That selection is not valid.");
      return changeCondition({ timeLimitSeconds: seconds || null }, timeLimitScreen);
    }
    case "fail-screen":
      return show(failActionScreen(gate, flow));
    case "fail-action": {
      const failAction = FAIL_ACTIONS.find((action) => action.value === value)?.value;
      if (!failAction) throw new UserFacingError("That selection is not valid.");
      if (failAction === "role") {
        // ロールが決まるまで保存できないため、今の設定を変えずに案内する
        const content = gate.failAction === "role" ? "" : "Now choose the roles to give in the second menu. Nothing was changed yet.";
        return show({ content, ...failActionScreen(gate, flow) });
      }
      return changeCondition(toFailColumns(failAction), failActionScreen);
    }
    case "fail-roles": {
      const changes = readFailRoles(interaction, gate);
      return changes ? changeCondition(changes, failActionScreen) : show(failActionScreen(gate, flow));
    }
    case "flags":
      return changeCondition(Object.fromEntries(GATE_FLAGS.map(({ key }) => [key, (values as string[]).includes(key)])));
    case "required":
      return changeCondition({ requiredRoleId: readRequiredRole(interaction, admin) });
    case "pause":
    case "resume":
      return showLater(() => setPaused(ctx, admin, gate, action === "pause"));
    case "sync":
      return showLater(async () => {
        const notice = await syncAndDescribe(ctx, { guildId: admin.guildId, gateId: gate.id });
        // 更新中にゲートが変更されていれば、その内容を表示する
        return showGate(ctx, await requireGate(ctx, admin, gate.id), notice || "✅ All start panels are up to date.");
      });
    case "post":
      return show(postScreen(gate, flow));
    case "channel":
      return showLater(async () => {
        const content = await handlePost(ctx, interaction, admin, gate);
        return showGate(ctx, await latestGate(ctx, gate), content);
      });
    case "cancel-cleanup":
    case "keep":
    case "allow-cleanup":
      return showLater(() => changeCleanup(ctx, admin, gate, action));
    case "preview":
      return defer(ctx, interaction, "reply", async () => {
        // 同じ問題を出題するほかのゲートの正解も見えるため、このゲートのロールだけでは判断しない
        await assertCanAccessQuestions(ctx, admin, await findCandidates(ctx.db, admin.guildId, gate.rules));
        const session = await startGatePreview(ctx, participant, gate);
        return sessionMessage({ session, gate });
      });
    case "attempts":
      return showLater(() => showStats(ctx, admin, gate));
    case "choose-member": {
      const userId = readMember(interaction);
      return showLater(() => showMember(ctx, admin, gate, userId));
    }
    case "member":
      return showLater(() => showMember(ctx, admin, gate, extra ?? "", Number(position)));
    case "clear":
      return showLater(() => askClearCooldown(ctx, admin, gate, extra ?? ""));
    case "confirm-clear":
      return showLater(() => clearCooldown(ctx, admin, gate, extra ?? ""));
    case "delete":
      return showLater(async () => {
        await assertCanManageGate(ctx, admin, gate);
        return deleteScreen(gate, await countGatePanels(ctx, gate));
      });
    case "confirm-delete":
      return showLater(async () => {
        await assertCanManageGate(ctx, admin, gate);
        if (!(await deleteGate(ctx.db, gate))) {
          throw new UserFacingError("The gate was changed or deleted by someone else, so it was not deleted. Please try again.");
        }
        ctx.activity.admin({ title: "Gate deleted", gate });
        const notice = await syncAndDescribe(ctx, { guildId: admin.guildId, gateId: gate.id }, true);
        const content = `🗑 Deleted "${truncate(gate.title, 100)}".\n${notice}`.trim();
        return { content, ...(await showGateList(ctx, admin)) };
      });
  }
  throw new UserFacingError(UNKNOWN_ACTION);
}

// ---- フォームの送信 --------------------------------------------------------

const readText = (fields: Map<string, ModalSubmitComponent>, name: string): string => {
  const component = fields.get(name);
  return component?.type === ComponentType.TextInput ? component.value.trim() : "";
};

/** フォームを開いた後に、ほかの人が変更した設定を上書きしないようにする */
function assertSameRevision(gate: Gate, revision: string | undefined): void {
  if (Number(revision) !== gate.revision) {
    throw new UserFacingError("The gate was changed by someone else after you opened this form, so nothing was saved. Please open it again.");
  }
}

function readProfile(
  interaction: APIModalSubmitInteraction,
  fields: Map<string, ModalSubmitComponent>,
  admin: Admin,
  /** 編集するゲート */
  current?: Gate,
): GateProfile {
  const title = readText(fields, field.title);
  if (!title) throw new UserFacingError("Enter a title.");

  const readRoles = (name: string, max: number): string[] | undefined => {
    const component = fields.get(name);
    if (component?.type !== ComponentType.RoleSelect) return undefined;
    const ids = component.values;
    if (ids.length > max || new Set(ids).size !== ids.length) {
      throw new UserFacingError(`Choose up to ${max} different roles.`);
    }
    return ids;
  };
  const check = (ids: string[], assert: typeof assertCanGrant) => {
    for (const id of ids) {
      const role = interaction.data.resolved?.roles?.[id];
      if (!role) throw new UserFacingError("Could not get the role.");
      assert(role, admin);
    }
  };
  const grant = readRoles(field.role, MAX_GRANT_ROLES);
  if (!grant?.length) throw new UserFacingError("Select a role to grant.");
  check(grant, assertCanGrant);
  // 解除の選択欄がない、旧バージョンのフォームからの送信では、今の指定を変えない
  const remove = readRoles(field.remove, MAX_REMOVE_ROLES) ?? current?.removeRoleIds ?? [];
  if (remove.some((id) => grant.includes(id))) {
    throw new UserFacingError("A role cannot be both granted and removed. Choose different roles.");
  }
  if (!current && remove.length > 0) assertCanChooseRemovals(admin);
  if (fields.has(field.remove)) check(remove, assertCanRemove);
  return { title, description: readText(fields, field.description) || null, ...toRoleColumns({ grant, remove }) };
}

export async function handleModal(
  ctx: HandlerContext,
  interaction: APIModalSubmitInteraction,
): Promise<APIInteractionResponse> {
  const admin = requireAdmin(interaction);
  const [namespace, action, id = "", revision, step] = interaction.data.custom_id.split(":");
  const fields = new Map(
    interaction.data.components.flatMap((c) =>
      c.type === ComponentType.Label ? [[c.component.custom_id, c.component] as const] : [],
    ),
  );
  if (namespace !== "admin" && namespace !== "setup") throw new UserFacingError(UNKNOWN_ACTION);
  const flow = flowOf(namespace);

  switch (action) {
    case "import": {
      const upload = fields.get(field.file);
      const fileId = upload?.type === ComponentType.FileUpload ? upload.values[0] : undefined;
      const attachment = fileId ? interaction.data.resolved?.attachments?.[fileId] : undefined;
      return importPack(ctx, interaction, admin, attachment);
    }
    case "new": {
      const gate = await createGate(ctx.db, admin.guildId, readProfile(interaction, fields, admin), ctx.now());
      ctx.activity.admin({ title: "Gate created", gate, details: describeGate(gate) });
      return ephemeralReply(await showStep(ctx, admin, gate, "rules", "✅ Draft created. Next, choose the questions."));
    }
    case "edit": {
      const current = await requireGate(ctx, admin, id);
      if (revision !== undefined) assertSameRevision(current, revision);
      const returnTo = flow === "setup" ? readStep(step) : null;
      const profile = readProfile(interaction, fields, admin, current);
      return defer(ctx, interaction, "update", async () => {
        const { gate, notice } = await changeGate(ctx, admin, current, profile);
        if (returnTo) return showStep(ctx, admin, gate, returnTo, `✅ Saved.\n${notice}`.trim());
        return showGate(ctx, gate, `✅ Saved. Anyone partway through this quiz will have to start over.\n${notice}`.trim());
      });
    }
    case "enter-percentage":
    case "enter-count": {
      const passType: PassInput = action === "enter-count" ? "count" : "percentage";
      const current = await requireGate(ctx, admin, id);
      assertSameRevision(current, revision);
      const { max } = PASS_INPUTS[passType];
      const passThreshold = parseChoice(readText(fields, field.threshold), 1, max, `Enter a whole number from 1 to ${max}.`);
      return defer(ctx, interaction, "update", async () => {
        const { gate, notice } = await changeGate(ctx, admin, current, { passType, passThreshold });
        return { content: notice, ...passScreen(gate, flow) };
      });
    }
  }
  throw new UserFacingError(UNKNOWN_ACTION);
}
