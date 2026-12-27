import { MessageFlags, type APIInteractionResponseCallbackData, type APIMessage } from "discord-api-types/v10";
import type { Gate, Panel } from "../db/schema";
import { closedPanelMessage, panelMessage, plural } from "../discord/messages";
import { createMissingCheck } from "../discord/presence";
import { editMessage, type Missing } from "../discord/rest";
import { findGateById } from "../services/gates";
import {
  claimStalePanels,
  countPanels,
  findPanel,
  releasePanels,
  type PanelCounts,
  type PanelScope,
} from "../services/panels";
import { deletionTime, recordPanel } from "../services/orphans";
import type { HandlerContext } from "./context";

/** 1回の操作で更新するパネルの数の上限。Workers の1リクエストあたりの通信回数の上限（無料プランで50回）に収める */
export const MAX_PANELS_PER_SYNC = 25;
/** ロールの確認（4秒）と結果の表示（8秒）を合わせて、応答後に処理を続けられる30秒に収める */
const SYNC_BUDGET_MS = 12_000;
const SYNC_CONCURRENCY = 4;
/** パネルが押されたときに、更新に失敗したものをもう一度試すまでの間隔 */
const CLICK_RETRY_MS = 60 * 60 * 1000;
const MAX_CHANNELS_SHOWN = 5;

async function hashMessage(message: APIInteractionResponseCallbackData): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(message)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface PanelView {
  message: APIInteractionResponseCallbackData;
  hash: string;
  /** ゲートが削除済みで、更新した後は記録が不要になる */
  closed: boolean;
  /** ゲートの自動削除の予定日時 */
  deletesAt: Date | null;
}

async function viewOf(gate: Gate | undefined): Promise<PanelView> {
  const message = gate ? panelMessage(gate) : closedPanelMessage();
  return { message, hash: await hashMessage(message), closed: !gate, deletesAt: gate ? deletionTime(gate) : null };
}

/** パネルが最新の内容を表示しているときの renderedHash */
export const currentPanelHash = async (gate: Gate): Promise<string> => (await viewOf(gate)).hash;

/** ゲートの最新の状態から、パネルに今表示するべき内容を作る。 */
const currentView = async (ctx: HandlerContext, { guildId, gateId }: PanelScope): Promise<PanelView> =>
  viewOf(gateId === null ? undefined : await findGateById(ctx.db, guildId, gateId));

export interface PanelSync {
  updated: number;
  failedChannels: string[];
  failed: number;
  /** 上限や時間切れで更新していない、またはほかのリクエストが更新中のもの */
  pending: number;
  /** この更新で最後のパネルの削除が分かり、ゲートを停止したときの、自動削除の予定日時 */
  deletesAt: Date | null;
}

/** チャンネルごとの制限に配慮し、同じチャンネルのパネルは順番に、別のチャンネルは並行して書き換える。 */
async function editPanels(ctx: HandlerContext, panels: Panel[], view: PanelView, deadline: number) {
  const outcome = { edited: [] as Panel[], gone: [] as { panel: Panel; missing: Missing }[], failed: [] as Panel[], skipped: [] as Panel[], causes: [] as string[] };
  const channels = [...new Set(panels.map((panel) => panel.channelId))].map((id) => panels.filter((panel) => panel.channelId === id));
  const work = async () => {
    for (let queue = channels.shift(); queue; queue = channels.shift()) {
      for (const [i, panel] of queue.entries()) {
        const remaining = deadline - ctx.now().getTime();
        if (remaining <= 0) {
          outcome.skipped.push(...queue.slice(i));
          break;
        }
        const result = await editMessage(ctx, panel, view.message, remaining);
        if (result.status === "failed") {
          // 権限不足や混雑は同じチャンネルのほかのパネルでも起きるため、残りは試さない
          outcome.failed.push(...queue.slice(i));
          outcome.causes.push(`Channel ${panel.channelId}\n${result.cause}`);
          break;
        }
        if (result.status === "gone") outcome.gone.push({ panel, missing: result.missing });
        else outcome.edited.push(panel);
      }
    }
  };
  await Promise.all(Array.from({ length: SYNC_CONCURRENCY }, work));
  return outcome;
}

/**
 * ないと言われた投稿のうち、削除されたと確かに言えるものを返す。言えないものは、更新の失敗として扱う。
 * ゲートを自動で削除する根拠になるため、定期実行の確認と同じ基準で判断する。
 */
async function confirmGone(
  ctx: HandlerContext,
  guildId: string,
  { gone, failed, causes }: Awaited<ReturnType<typeof editPanels>>,
  deadline: number,
): Promise<Panel[]> {
  const check = createMissingCheck(ctx, guildId, deadline);
  const confirmed: Panel[] = [];
  for (const { panel, missing } of gone) {
    const result = await check(panel.channelId, missing);
    if (result.status === "missing") {
      confirmed.push(panel);
      continue;
    }
    failed.push(panel);
    causes.push(`Channel ${panel.channelId}\nThe start panel seems to be deleted, but this could not be confirmed: ${result.cause}`);
  }
  return confirmed;
}

/**
 * 古い内容のパネルを、ゲートの最新の状態に合わせる。ゲートが削除済みならボタンを無効にする。
 * 更新中に別の変更があれば、処理する権利を手放した後に最新の状態を読み直して、もう一度更新する。
 * 権利を得られなかった側の変更は、権利を持つ側のこの確認で反映される。
 */
export async function syncPanels(
  ctx: HandlerContext,
  scope: PanelScope,
  { budgetMs = SYNC_BUDGET_MS, attemptedBefore }: { budgetMs?: number; attemptedBefore?: Date } = {},
): Promise<PanelSync> {
  const deadline = ctx.now().getTime() + budgetMs;
  const updated = new Set<string>();
  let failed: Panel[] = [];
  let causes: string[] = [];
  let quota = MAX_PANELS_PER_SYNC;
  let lost = false;
  let view = await currentView(ctx, scope);
  for (;;) {
    const claimedAt = ctx.now();
    const claimed = await claimStalePanels(ctx.db, scope, view.hash, claimedAt, { limit: quota, attemptedBefore });
    if (claimed.length === 0) break;
    quota -= claimed.length;

    const outcome = await editPanels(ctx, claimed, view, deadline);
    const ids = (panels: Panel[]) => panels.map((panel) => panel.messageId);
    const gone = outcome.gone.map(({ panel }) => panel);
    const missing = view.closed ? [] : await confirmGone(ctx, scope.guildId, outcome, deadline);
    lost ||= missing.length > 0;
    await releasePanels(ctx.db, scope, claimedAt, ctx.now(), view.hash, {
      done: view.closed ? [] : ids(outcome.edited),
      missing: ids(missing),
      removed: view.closed ? ids([...gone, ...outcome.edited]) : [],
      failed: ids(outcome.failed),
      skipped: ids(outcome.skipped),
    });
    for (const id of ids(outcome.edited)) updated.add(id);
    ({ failed, causes } = outcome);

    const latest = await currentView(ctx, scope);
    if (latest.hash === view.hash || quota <= 0 || ctx.now().getTime() >= deadline) {
      view = latest;
      break;
    }
    view = latest;
  }

  if (causes.length > 0) {
    ctx.report({ title: view.closed ? "Start panels not turned off" : "Start panels not updated", cause: causes.join("\n") });
  }
  const { stale } = await countPanels(ctx.db, scope, view.hash);
  return {
    updated: updated.size,
    failed: failed.length,
    failedChannels: [...new Set(failed.map((panel) => panel.channelId))],
    pending: Math.max(0, stale - failed.length),
    deletesAt: lost ? view.deletesAt : null,
  };
}

function describeSync({ updated, failed, failedChannels, pending, deletesAt }: PanelSync, closed: boolean): string {
  const button = closed ? "**Turn off old panels** under **Manage gates**" : "**Update start panels** on the gate's screen";
  const lines = [];
  if (updated > 0) lines.push(closed ? `Turned off the button on ${plural(updated, "start panel")}.` : `🔄 Updated ${plural(updated, "start panel")}.`);
  if (failed > 0) {
    const shown = failedChannels.slice(0, MAX_CHANNELS_SHOWN).map((id) => `<#${id}>`);
    const rest = failedChannels.length - shown.length;
    lines.push(
      `⚠️ Could not ${closed ? "turn off" : "update"} ${plural(failed, "start panel")} in ${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}. Check that the bot can view the channel and read its message history, then press ${button}.`,
    );
  }
  if (pending > 0) lines.push(`⏳ ${plural(pending, "start panel")} still to ${closed ? "turn off" : "update"}. Press ${button} to continue.`);
  if (failed + pending > 0) {
    lines.push(closed ? "Nobody can start the deleted quiz from them." : "They may show old details, but the current settings already apply when someone presses them.");
  }
  if (deletesAt) {
    lines.push(
      `🗑 Every recorded start panel of this gate was deleted, so new attempts are stopped and the gate will be deleted <t:${Math.floor(deletesAt.getTime() / 1000)}:R>. To keep it, use **Post start panel**, **Cancel deletion** or **Keep gate** on the gate's screen.`,
    );
  }
  return lines.join("\n");
}

/**
 * 管理者の操作の結果をパネルに反映し、管理者に見せる説明を返す（知らせることがなければ空）。
 * 操作そのものは保存済みのため、反映に失敗しても例外は投げない。
 */
export async function syncAndDescribe(ctx: HandlerContext, scope: PanelScope, closed = false): Promise<string> {
  try {
    return describeSync(await syncPanels(ctx, scope), closed);
  } catch (error) {
    ctx.report({ title: "Start panel update failed", cause: error });
    return "⚠️ Your change was saved, but the start panels could not be updated. They may show old details.";
  }
}

export const countGatePanels = async (ctx: HandlerContext, gate: Gate): Promise<PanelCounts> =>
  countPanels(ctx.db, { guildId: gate.guildId, gateId: gate.id }, await currentPanelHash(gate));

export const countOldPanels = async (ctx: HandlerContext, guildId: string): Promise<number> =>
  (await countPanels(ctx.db, { guildId, gateId: null }, "")).total;

/**
 * 投稿したパネルを記録し、投稿中に変更や削除があれば反映する。自動削除の予約があれば取り消す。
 * すでに投稿済みのため、失敗しても例外は投げず、管理者に見せる説明を返す。
 */
export async function trackPostedPanel(
  ctx: HandlerContext,
  gate: Gate,
  channelId: string,
  messageId: string | null,
): Promise<string> {
  try {
    if (!messageId) throw new Error("Discord did not return the message ID.");
    const ref = { guildId: gate.guildId, gateId: gate.id, messageId };
    await recordPanel(ctx.db, { ...ref, channelId }, (await viewOf(gate)).hash, ctx.now(), true);
    await syncPanels(ctx, ref, { budgetMs: 4000 });
    return "";
  } catch (error) {
    ctx.report({ title: "Posted start panel could not be recorded", cause: error });
    return "\n⚠️ It could not be recorded, so it will not update automatically until someone presses **Start quiz** on it.";
  }
}

/** ほかのサーバーに配信されたお知らせの複製は、Bot からは書き換えられない */
const isTrackable = (message: APIMessage): boolean =>
  ((message.flags ?? 0) & (MessageFlags.IsCrosspost | MessageFlags.Ephemeral)) === 0;

/**
 * 自動削除を予約したゲートのパネルが押されたら、まだ使われているため、予約を取り消して最新のゲートを返す。
 * 手動で停止していれば、停止したままになる。
 */
export async function reviveGate(ctx: HandlerContext, message: APIMessage, gate: Gate): Promise<Gate | undefined> {
  if (!gate.orphanedAt || !isTrackable(message)) return gate;
  const { guildId, id: gateId } = gate;
  await recordPanel(ctx.db, { messageId: message.id, channelId: message.channel_id, guildId, gateId }, null, ctx.now());
  return findGateById(ctx.db, guildId, gateId);
}

/**
 * 押されたパネルが未記録なら記録し、内容が古ければ更新する。
 * ID を記録する前のバージョンで投稿されたパネルは、これによって自動更新の対象になる。
 */
export async function refreshClickedPanel(
  ctx: HandlerContext,
  message: APIMessage,
  guildId: string,
  gateId: string,
  gate: Gate | undefined,
): Promise<void> {
  if (!isTrackable(message)) return;
  const messageId = message.id;
  const panel = await findPanel(ctx.db, messageId);
  if (!panel || panel.missingAt) await recordPanel(ctx.db, { messageId, channelId: message.channel_id, guildId, gateId }, null, ctx.now());
  if (panel && panel.renderedHash === (await viewOf(gate)).hash) return;
  await syncPanels(ctx, { guildId, gateId, messageId }, { attemptedBefore: new Date(ctx.now().getTime() - CLICK_RETRY_MS) });
}
