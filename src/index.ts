import {
  InteractionResponseType,
  InteractionType,
  type APIInteraction,
  type APIInteractionResponse,
} from "discord-api-types/v10";
import { Hono } from "hono";
import { createActivityLog } from "./activity";
import { createDb } from "./db/client";
import { ephemeralReply } from "./discord/messages";
import { verifyDiscordRequest } from "./discord/verify";
import type { Env } from "./env";
import { UserFacingError } from "./errors";
import { handleAdminComponent, handleCommand, handleModal } from "./handlers/admin";
import { handleComponent } from "./handlers/component";
import type { HandlerContext } from "./handlers/context";
import { createReporter } from "./report";
import { runCleanup } from "./services/cleanup";

async function dispatch(ctx: HandlerContext, interaction: APIInteraction): Promise<APIInteractionResponse | null> {
  try {
    switch (interaction.type) {
      case InteractionType.Ping:
        return { type: InteractionResponseType.Pong };
      case InteractionType.ApplicationCommand:
        return await handleCommand(interaction);
      case InteractionType.MessageComponent:
        return interaction.data.custom_id.startsWith("admin:")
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

/** 引数は外部との境界（通信・時刻・乱数・待機）をテストで差し替えるためのもの。 */
export function createApp(overrides: Partial<Pick<HandlerContext, "fetch" | "now" | "rng" | "sleep">> = {}) {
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

    const base: Omit<HandlerContext, "report" | "activity"> = {
      env: c.env,
      db: createDb(c.env.DB),
      fetch: (input, init) => fetch(input, init),
      now: () => new Date(),
      rng: Math.random,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      waitUntil: (task) => c.executionCtx.waitUntil(task),
      ...overrides,
    };
    const userId = interaction.member?.user.id;
    const report = createReporter(base, interaction.guild_id, userId);
    const activity = createActivityLog({ ...base, report }, interaction.guild_id, userId);
    const response = await dispatch({ ...base, report, activity }, interaction);
    return response ? c.json(response) : c.text("unsupported interaction type", 400);
  });

  return app;
}

const app = createApp();

export default {
  fetch: app.fetch,
  /** wrangler.toml の crons で定期的に実行される */
  scheduled: (controller, env) => runCleanup(createDb(env.DB), new Date(controller.scheduledTime)),
} satisfies ExportedHandler<Env>;
