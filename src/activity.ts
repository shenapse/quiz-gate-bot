import type { APIInteractionResponseCallbackData } from "discord-api-types/v10";
import { adminLogMessage, attemptLogMessage, type AdminAction, type AttemptEvent } from "./discord/activity-messages";
import { describeResponse, sendMessage } from "./discord/rest";
import type { HandlerContext } from "./handlers/context";
import type { Report } from "./report";
import type { FailOutcome } from "./services/roles";
import { claimGrantFailureLog, releaseGrantFailureLog } from "./services/sessions";
import { getLogSettings } from "./services/settings";
import { claimTimeoutLogs } from "./services/timeouts";

/** サーバーで設定されたチャンネルに、合否と管理操作を残す。応答を待たせず、失敗しても例外を投げない。 */
export interface ActivityLog {
  /** 本番の受験の合否と、ロールの付与の結果 */
  attempt: (event: AttemptEvent) => void;
  /** 時間切れで終了した本番の受験のうち、まだ投稿していないもの。`failure` は、不合格時の動作を行ったときの結果 */
  timeouts: (sessionIds: string[], failure?: FailOutcome | null) => void;
  /** 成功した管理操作。`channels` を渡すと、設定中のチャンネルの代わりにそこへ投稿する */
  admin: (action: AdminAction, channels?: (string | null)[]) => void;
}

type ActivityContext = Omit<HandlerContext, "activity" | "rng" | "onTimedOut">;

async function send(ctx: Omit<ActivityContext, "waitUntil">, channelId: string, message: APIInteractionResponseCallbackData): Promise<void> {
  const response = await sendMessage(ctx, channelId, message);
  if (!response.ok) throw new Error(`Channel ${channelId}\n${await describeResponse(response)}`);
}

async function postAttempt(ctx: ActivityContext, guildId: string, event: AttemptEvent, at: Date): Promise<void> {
  const { attemptLogChannelId } = await getLogSettings(ctx.db, guildId);
  if (!attemptLogChannelId) return;
  const { kind, session, grant } = event;
  const failed = grant?.status === "failed";
  // 合否は必ず投稿し、再試行の失敗は、この合格についてまだ失敗を知らせていないときだけ投稿する
  if (failed && !(await claimGrantFailureLog(ctx.db, session.id, at)) && kind === "retry") return;
  try {
    await send(ctx, attemptLogChannelId, attemptLogMessage(event, at));
  } catch (error) {
    if (failed) await releaseGrantFailureLog(ctx.db, session.id);
    throw error;
  }
}

/** 1回に投稿する件数の上限。失敗して再試行と報告をしても、Workers の無料プランの通信回数の上限（50回）に収める */
const MAX_TIMEOUT_POSTS = 8;
/** 1件の投稿にまとめる受験の数。Discord の埋め込みの上限（10個、合計6000文字）に収める */
const TIMEOUTS_PER_POST = 10;

/** 時間切れの合否を投稿する。`sessionIds` を省略すると、すべてのサーバーの未投稿のものを古い順に投稿する。 */
export async function postTimeouts(
  ctx: Omit<ActivityContext, "report" | "waitUntil">,
  reportFor: (guildId: string) => Report,
  sessionIds?: string[],
  failure?: FailOutcome | null,
): Promise<void> {
  const batches = await claimTimeoutLogs(ctx.db, { now: ctx.now(), sessionIds, maxBatches: MAX_TIMEOUT_POSTS, batchSize: TIMEOUTS_PER_POST });
  for (const { guildId, channelId, timeouts } of batches) {
    const report = reportFor(guildId);
    const embeds = timeouts.flatMap((t) => attemptLogMessage({ ...t, kind: "finished", grant: null, failure }, ctx.now()).embeds ?? []);
    await send({ ...ctx, report }, channelId, { embeds, allowed_mentions: { parse: [] } }).catch((error) =>
      report({ title: "Could not post to the quiz results log", cause: error }),
    );
  }
}

export function createActivityLog(ctx: ActivityContext, guildId: string | undefined, userId: string | undefined): ActivityLog {
  const run = (name: string, task: Promise<unknown>) =>
    ctx.waitUntil(task.catch((error) => ctx.report({ title: `Could not post to the ${name}`, cause: error })));

  return {
    attempt(event) {
      if (guildId) run("quiz results log", postAttempt(ctx, guildId, event, ctx.now()));
    },
    timeouts(sessionIds, failure) {
      run("quiz results log", postTimeouts(ctx, () => ctx.report, sessionIds, failure));
    },
    admin(action, channels) {
      if (!guildId || !userId) return;
      const at = ctx.now();
      const post = async () => {
        const message = adminLogMessage(action, userId, at);
        const targets = channels ?? [(await getLogSettings(ctx.db, guildId)).adminLogChannelId];
        for (const channelId of new Set(targets)) if (channelId) run("admin action log", send(ctx, channelId, message));
      };
      run("admin action log", post());
    },
  };
}
