import type { APIInteractionResponseCallbackData } from "discord-api-types/v10";
import { orphanDeletedMessage, orphanNoticeMessage } from "../discord/activity-messages";
import { createMissingCheck, probeMessage } from "../discord/presence";
import { sendMessage, type HttpContext } from "../discord/rest";
import type { Db } from "../db/client";
import { describeCause } from "../report";
import {
  claimOrphanNotices,
  claimPanelChecks,
  deleteOrphans,
  finishOrphanNotice,
  purgeMissingPanels,
  reconcileOrphans,
  saveCheckResults,
  type CheckResults,
} from "../services/orphans";
import { getLogSettings } from "../services/settings";

/** wrangler.toml の crons のうち、開始パネルの確認のもの。整理（毎時17分）と通信の上限を分け合わないよう、別の時刻に実行する */
export const PANEL_CHECK_CRON = "7,27,47 * * * *";

/** 1回に確かめるパネルの数の上限 */
export const MAX_PANEL_CHECKS = 15;
/*
 * 1回の通信回数の上限。再試行を含めて、Workers の無料プランの上限（50回）に収める。
 * データベースのクエリも、1回の実行で30回ほどに収まる。
 */
const MAX_CHECK_REQUESTS = 30;
const MAX_POST_REQUESTS = 18;
/** 1つのパネルを確かめるのに必要な通信回数（投稿の読み取りと、サーバーの状態の読み取り4回） */
const REQUESTS_PER_CHECK = 5;
const MAX_DELETIONS = 2;
const MAX_NOTICES = 4;

type CheckContext = HttpContext & { db: Db };

/** `max` 回を超える通信を、送らずに失敗させる */
function limitRequests<T extends HttpContext>(ctx: T, max: number): { ctx: T; remaining: () => number } {
  let remaining = max;
  return {
    ctx: {
      ...ctx,
      fetch: async (input, init) => {
        if (remaining <= 0) throw new Error("The request limit of this run was reached");
        remaining--;
        return ctx.fetch(input, init);
      },
    },
    remaining: () => remaining,
  };
}

async function checkPanels(base: CheckContext) {
  const { ctx, remaining } = limitRequests(base, MAX_CHECK_REQUESTS);
  const claimedAt = ctx.now();
  const claimed = await claimPanelChecks(ctx.db, claimedAt, MAX_PANEL_CHECKS);
  const results: CheckResults = { present: [], missing: [], denied: [], skipped: [] };
  const checks = new Map<string, ReturnType<typeof createMissingCheck>>();
  let unknown = 0;
  let halted = false;
  for (const { messageId, channelId, guildId } of claimed) {
    // 途中で上限に達して不明になるくらいなら、次回に確かめる
    if (halted || remaining() < REQUESTS_PER_CHECK) {
      results.skipped.push(messageId);
      continue;
    }
    const probe = await probeMessage(ctx, { channelId, messageId });
    if (!checks.has(guildId)) checks.set(guildId, createMissingCheck(ctx, guildId));
    const result = probe.status === "missing" ? await checks.get(guildId)!(channelId, probe.missing) : probe;
    if (result.status === "unknown") {
      unknown++;
      if (result.denied) results.denied.push(messageId);
      halted = result.halt ?? false;
    } else {
      results[result.status].push(messageId);
    }
  }
  if (claimed.length > 0) await saveCheckResults(ctx.db, claimedAt, ctx.now(), results);
  return { present: results.present.length, missing: results.missing.length, unknown, skipped: results.skipped.length };
}

/** 管理操作のログとエラーログのうち、設定されているものに投稿する。1つでも投稿できれば true */
async function notifyStaff(ctx: CheckContext, guildId: string, message: APIInteractionResponseCallbackData): Promise<boolean> {
  const { adminLogChannelId, logChannelId } = await getLogSettings(ctx.db, guildId);
  let posted = false;
  for (const channelId of new Set([adminLogChannelId, logChannelId])) {
    if (!channelId) continue;
    try {
      const response = await sendMessage(ctx, channelId, message);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      posted = true;
    } catch (error) {
      console.error("Could not post a gate cleanup notice", describeCause(error));
    }
  }
  return posted;
}

async function removeOrphans(ctx: CheckContext): Promise<number> {
  const deleted = await deleteOrphans(ctx.db, ctx.now(), MAX_DELETIONS);
  for (const gate of deleted) await notifyStaff(ctx, gate.guildId, orphanDeletedMessage(gate, ctx.now()));
  return deleted.length;
}

async function postNotices(ctx: CheckContext): Promise<number> {
  let posted = 0;
  for (const notice of await claimOrphanNotices(ctx.db, ctx.now(), MAX_NOTICES)) {
    if (!(await notifyStaff(ctx, notice.gate.guildId, orphanNoticeMessage(notice, ctx.now())))) continue;
    await finishOrphanNotice(ctx.db, notice);
    posted++;
  }
  return posted;
}

/**
 * 開始パネルが残っているかを順番に確かめ、すべて削除されたゲートの停止、通知、削除を進める。
 * どの段階もデータベースの状態だけから続きを判断するため、途中で止まっても、重ねて実行しても問題ない。
 */
export async function runPanelChecks(base: CheckContext): Promise<void> {
  const failed: string[] = [];
  const step = async <T>(name: string, run: () => Promise<T>): Promise<T | null> => {
    try {
      return await run();
    } catch (error) {
      failed.push(name);
      console.error(`Panel check failed: ${name}`, describeCause(error));
      return null;
    }
  };
  const { ctx } = limitRequests(base, MAX_POST_REQUESTS);

  const checked = await step("check", () => checkPanels(base));
  const reservations = await step("reconcile", () => reconcileOrphans(ctx.db, ctx.now()));
  const deleted = await step("delete", () => removeOrphans(ctx));
  const notices = await step("notify", () => postNotices(ctx));
  await step("purge", () => purgeMissingPanels(ctx.db, ctx.now()));

  // サーバーやゲートを特定できる情報は残さない
  console.log(JSON.stringify({ message: "Panel check", ...checked, ...reservations, deleted, notices, failed }));
  // Cloudflare の実行履歴にも失敗として残す
  if (failed.length > 0) throw new Error(`Panel check failed: ${failed.join(", ")}`);
}
