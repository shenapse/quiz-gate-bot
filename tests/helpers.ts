import { readdirSync, readFileSync } from "node:fs";
import { getPlatformProxy } from "wrangler";
import { createDb } from "../src/db/client";
import type { Env } from "../src/env";
import { createApp } from "../src/index";
import { parseQuizPack } from "../src/quiz/format";
import { upsertPack } from "../src/services/packs";

export const GUILD = "100000000000000001";
export const OTHER_GUILD = "100000000000000002";
export const USER = "200000000000000001";
export const ROLE = "300000000000000001";
export const MANAGE_GUILD = "32";

const toHex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

/** 本物の D1 (workerd) に実際のマイグレーションを適用し、署名付きリクエストを送るテスト環境 */
export async function createHarness() {
  const platform = await getPlatformProxy<Pick<Env, "DB">>({ persist: false });
  const d1 = platform.env.DB;
  for (const file of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) {
    const statements = readFileSync(`migrations/${file}`, "utf8").split("--> statement-breakpoint");
    await d1.batch(statements.map((sql) => d1.prepare(sql)));
  }

  const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = toHex((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
  const env: Env = { DB: d1, DISCORD_PUBLIC_KEY: publicKey, DISCORD_BOT_TOKEN: "test-token" };

  const state = {
    now: new Date("2026-01-01T00:00:00Z"),
    requests: [] as { url: string; method: string; init?: RequestInit }[],
    respond: (_url: string): Response => new Response(null, { status: 204 }),
  };
  const app = createApp({
    now: () => state.now,
    rng: Math.random,
    fetch: async (url, init) => {
      state.requests.push({ url, method: init?.method ?? "GET", init });
      return state.respond(url);
    },
  });

  const pending: Promise<unknown>[] = [];
  const executionCtx = {
    waitUntil: (task: Promise<unknown>) => void pending.push(task),
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext;

  async function post(body: string, headers?: Record<string, string>): Promise<Response> {
    const timestamp = "1700000000";
    const signature = toHex(
      await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(timestamp + body)),
    );
    return app.request(
      "/interactions",
      {
        method: "POST",
        body,
        headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp, ...headers },
      },
      env,
      executionCtx,
    );
  }

  async function send(interaction: object): Promise<any> {
    const response = await post(JSON.stringify(interaction));
    if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    const json = await response.json();
    await Promise.all(pending.splice(0));
    return json;
  }

  interface Who {
    guild?: string;
    user?: string;
    roles?: string[];
    permissions?: string;
  }
  const base = ({ guild = GUILD, user = USER, roles = [], permissions = "0" }: Who) => ({
    application_id: "app",
    token: "interaction-token",
    guild_id: guild,
    member: { user: { id: user }, roles, permissions },
  });

  return {
    d1,
    db: createDb(d1),
    env,
    app,
    state,
    post,
    send,
    dispose: () => platform.dispose(),
    async reset() {
      await d1.batch(["quiz_sessions", "gates", "questions", "quiz_packs"].map((t) => d1.prepare(`DELETE FROM ${t}`)));
      state.now = new Date("2026-01-01T00:00:00Z");
      state.requests = [];
      state.respond = () => new Response(null, { status: 204 });
    },
    advance(seconds: number) {
      state.now = new Date(state.now.getTime() + seconds * 1000);
    },
    admin(name: string, options: Record<string, string | number | boolean> = {}, who: Who = {}, resolved?: object) {
      return send({
        ...base({ permissions: MANAGE_GUILD, ...who }),
        type: 2,
        data: {
          type: 1,
          name: "quiz-admin",
          resolved,
          options: [{ type: 1, name, options: Object.entries(options).map(([n, value]) => ({ name: n, value })) }],
        },
      });
    },
    createGate(options: Record<string, string | number | boolean> = {}, who: Who = {}, role: object = {}) {
      return this.admin(
        "gate-create",
        { slug: "gate", title: "Gate", role: ROLE, rules: "builtin:math=2", ...options },
        who,
        { roles: { [ROLE]: { id: ROLE, managed: false, permissions: "0", ...role } } },
      );
    },
    click(customId: string, who: Who = {}, values?: string[]) {
      return send({
        ...base(who),
        type: 3,
        data: values
          ? { custom_id: customId, component_type: 3, values }
          : { custom_id: customId, component_type: 2 },
      });
    },
    async gateId(slug = "gate"): Promise<string> {
      return (await d1.prepare("SELECT id FROM gates WHERE slug = ?").bind(slug).first<string>("id"))!;
    },
    async start(who: Who = {}) {
      return this.click(`quiz:start:${await this.gateId()}`, who);
    },
    /** 表示中の問題に正解または不正解を答える */
    async answer(message: any, correct: boolean, who: Who = {}) {
      const component = message.data.components[0].components[0];
      const [, , sessionId, index] = component.custom_id.split(":");
      const json = await d1
        .prepare("SELECT questions_snapshot_json AS s FROM quiz_sessions WHERE id = ?")
        .bind(sessionId)
        .first<string>("s");
      const question = JSON.parse(json!)[Number(index)];
      const right: number[] = question.choices.flatMap((c: any, i: number) => (question.answers.includes(c.id) ? [i] : []));
      const wrong = [question.choices.findIndex((c: any) => !question.answers.includes(c.id))];
      const picks = correct ? right : wrong;
      return component.type === 3
        ? this.click(component.custom_id, who, picks.map(String))
        : this.click(`quiz:ans:${sessionId}:${index}:${picks[0]}`, who);
    },
    async finish(message: any, correct: boolean, who: Who = {}) {
      let current = message;
      while (/^quiz:(ans|sel):/.test(current.data.components?.[0]?.components[0].custom_id ?? "")) {
        current = await this.answer(current, correct, who);
      }
      return current;
    },
    grants() {
      return state.requests.filter((r) => r.method === "PUT");
    },
    seed(questions: object[], { slug = "pack", guildId = null as string | null, ...pack }: Record<string, any> = {}) {
      const input = parseQuizPack(JSON.stringify({ slug, name: slug, ...pack, questions }), "json");
      return upsertPack(d1, input, { guildId });
    },
  };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

export const question = (key: string, category = "math", extra: object = {}) => ({
  key,
  category,
  type: "single",
  prompt: `prompt ${key}`,
  choices: [
    { id: "a", label: "A" },
    { id: "b", label: "B" },
    { id: "c", label: "C" },
  ],
  answers: ["a"],
  explanation: `because ${key}`,
  ...extra,
});
