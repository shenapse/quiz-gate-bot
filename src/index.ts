import {
  InteractionResponseType,
  InteractionType,
  type APIInteraction,
  type APIInteractionResponse,
} from "discord-api-types/v10";
import { Hono } from "hono";
import { createActivityLog, postTimeouts } from "./activity";
import { createDb } from "./db/client";
import { ephemeralReply } from "./discord/messages";
import { verifyDiscordRequest } from "./discord/verify";
import type { Env } from "./env";
import { UserFacingError } from "./errors";
import { handleAdminComponent, handleCommand, handleModal } from "./handlers/admin";
import { handleComponent } from "./handlers/component";
import type { HandlerContext } from "./handlers/context";
import { PANEL_CHECK_CRON, runPanelChecks } from "./handlers/panel-checks";
import { GUILD_CHECK_CRON, runGuildChecks } from "./handlers/guild-checks";
import { createReporter, describeCause } from "./report";
import { runCleanup } from "./services/cleanup";
import { cancelDeparture } from "./services/departures";

async function dispatch(ctx: HandlerContext, interaction: APIInteraction): Promise<APIInteractionResponse | null> {
  try {
    // サーバーが使われているため、削除の予約を取り消す。並行する削除がこの操作の変更を消さないよう、必ず処理の前に済ませる
    if (interaction.guild_id) await cancelDeparture(ctx.db, interaction.guild_id);
    switch (interaction.type) {
      case InteractionType.Ping:
        return { type: InteractionResponseType.Pong };
      case InteractionType.ApplicationCommand:
        return await handleCommand(interaction);
      case InteractionType.MessageComponent:
        return /^(admin|setup):/.test(interaction.data.custom_id)
          ? await handleAdminComponent(ctx, interaction)
          : await handleComponent(ctx, interaction);
      case InteractionType.ModalSubmit:
        return await handleModal(ctx, interaction);
      default:
        return null;
    }
  } catch (error) {
    if (error instanceof UserFacingError) return ephemeralReply(`❌ ${error.message}`);
    ctx.report({ title: "Interaction failed", cause: error });
    return ephemeralReply("❌ Something went wrong. Please try again in a moment.");
  }
}

/** 外部との境界（通信・時刻・乱数・待機） */
type Boundary = Pick<HandlerContext, "fetch" | "now" | "rng" | "sleep">;

const boundary: Boundary = {
  fetch: (input, init) => fetch(input, init),
  now: () => new Date(),
  rng: Math.random,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** 引数は境界をテストで差し替えるためのもの。 */
export function createApp(overrides: Partial<Boundary> = {}) {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/", (c) => c.text("Quiz Gate Bot"));

  app.post("/interactions", async (c) => {
    const body = await c.req.text();
    const verified = await verifyDiscordRequest(
      body,
      c.req.header("X-Signature-Ed25519"),
      c.req.header("X-Signature-Timestamp"),
      c.env.DISCORD_PUBLIC_KEY,
    );
    if (!verified) return c.text("invalid request signature", 401);

    let interaction: APIInteraction;
    try {
      interaction = JSON.parse(body) as APIInteraction;
    } catch {
      return c.text("invalid JSON", 400);
    }

    const base: Omit<HandlerContext, "report" | "activity" | "onTimedOut"> = {
      env: c.env,
      db: createDb(c.env.DB),
      waitUntil: (task) => c.executionCtx.waitUntil(task),
      ...boundary,
      ...overrides,
    };
    const userId = interaction.member?.user.id;
    const report = createReporter(base, interaction.guild_id, userId);
    const activity = createActivityLog({ ...base, report }, interaction.guild_id, userId);
    const response = await dispatch({ ...base, report, activity, onTimedOut: activity.timeouts }, interaction);
    return response ? c.json(response) : c.text("unsupported interaction type", 400);
  });

  return app;
}

/** 古いデータを整理し、操作がないまま時間切れになった受験を合否のログに投稿する。 */
export async function runScheduled(env: Env, scheduledAt: Date, overrides: Partial<Boundary> = {}): Promise<void> {
  const db = createDb(env.DB);
  const reports: Promise<unknown>[] = [];
  const ctx = { env, db, ...boundary, ...overrides };
  const reportFor = (guildId: string) =>
    createReporter({ ...ctx, waitUntil: (task) => void reports.push(task) }, guildId, undefined);
  try {
    await runCleanup(db, scheduledAt);
  } finally {
    // 一部の整理に失敗しても、終了できた受験は投稿する
    await postTimeouts(ctx, reportFor).catch((error) => console.error("Failed to post timed-out attempts", describeCause(error)));
    await Promise.all(reports);
  }
}

/** 投稿済みの開始パネルが残っているかを確かめ、使われなくなったゲートを整理する。 */
export const runPanelCheck = (env: Env, overrides: Partial<Boundary> = {}): Promise<void> =>
  runPanelChecks({ env, db: createDb(env.DB), ...boundary, ...overrides });

/** Bot が退出したサーバーを確かめ、猶予が過ぎたもののデータを整理する。 */
export const runGuildCheck = (env: Env, overrides: Partial<Boundary> = {}): Promise<void> =>
  runGuildChecks({ env, db: createDb(env.DB), ...boundary, ...overrides });

const app = createApp();

export default {
  fetch: app.fetch,
  /** wrangler.toml の crons で定期的に実行される */
  scheduled: (controller, env) => {
    if (controller.cron === PANEL_CHECK_CRON) return runPanelCheck(env);
    if (controller.cron === GUILD_CHECK_CRON) return runGuildCheck(env);
    return runScheduled(env, new Date(controller.scheduledTime));
  },
} satisfies ExportedHandler<Env>;
