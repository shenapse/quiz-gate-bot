import { readdirSync, readFileSync } from "node:fs";
import { getPlatformProxy } from "wrangler";
import { createDb } from "../src/db/client";
import type { Env } from "../src/env";
import { createApp, runGuildCheck, runPanelCheck, runScheduled } from "../src/index";
import { parseQuizPack, type QuizPackInput } from "../src/quiz/format";
import { buildPackUpsert } from "../src/quiz/pack-sql";
import type { GateRule, QuizSource } from "../src/quiz/rules";
import { createGate, updateGate, type GateChanges } from "../src/services/gates";

export const GUILD = "100000000000000001";
export const OTHER_GUILD = "100000000000000002";
export const USER = "200000000000000001";
export const ROLE = "300000000000000001";
export const MANAGE_GUILD = "32";

/** `builtin:math=2, guild:physics=1` 形式でルールを書くためのテスト用の略記 */
export const rules = (input: string): GateRule[] =>
  input.split(",").map((part) => {
    const [, source, category, count] = /^\s*(\w+):(.+)=(\d+)\s*$/.exec(part)!;
    return { source: source as QuizSource, category: category!, count: Number(count) };
  });

export const upsertPack = (d1: D1Database, pack: QuizPackInput, owner: { guildId: string | null }) =>
  d1.batch(buildPackUpsert(pack, owner).map(({ sql, params }) => d1.prepare(sql).bind(...params)));

const toHex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

export const BOT = "700000000000000001";
export const BOT_ROLE = "300000000000000009";
const MANAGE_ROLES = "268435456";
/** 「チャンネルを見る」と「メッセージ履歴を読む」 */
const READ_MESSAGES = "66560";
/** サーバーに残っているチャンネル */
export const CHANNEL = "400000000000000001";

/** 付与できる状態のサーバーのロール一覧 */
export const guildRoles = ({ target = {}, bot = {} }: { target?: object; bot?: object } = {}) => [
  { id: GUILD, position: 0, managed: false, permissions: READ_MESSAGES },
  { id: ROLE, position: 1, managed: false, permissions: "0", ...target },
  { id: BOT_ROLE, position: 2, managed: true, permissions: MANAGE_ROLES, ...bot },
];

let nextMessageId = 0;

/** 権限のないロールと、それを付与できる Bot がいるサーバーとして応答し、それ以外は成功とする */
export const defaultRespond = (url: string, _method = "GET"): Response => {
  if (/\/guilds\/\d+\/roles\/\d+$/.test(url)) return Response.json({ id: ROLE, managed: false, permissions: "0" });
  if (/\/guilds\/\d+\/roles$/.test(url)) return Response.json(guildRoles());
  if (/\/guilds\/\d+\/channels$/.test(url)) return Response.json([{ id: CHANNEL, permission_overwrites: [] }]);
  if (url.endsWith("/users/@me")) return Response.json({ id: BOT });
  if (url.endsWith(`/members/${BOT}`)) return Response.json({ roles: [BOT_ROLE] });
  if (/\/channels\/\d+\/messages$/.test(url)) return Response.json({ id: `80000000000${++nextMessageId}` });
  return new Response(null, { status: 204 });
};

/** インタラクションへの遅延応答の確定、または追加のメッセージ */
export const isWebhook = (url: string) => url.includes("/webhooks/");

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
    sleeps: [] as number[],
    /** 待機が予定より長引く時間（ミリ秒） */
    oversleepMs: 0,
    respond: defaultRespond as (url: string, method: string) => Response | Promise<Response>,
  };
  const boundary: NonNullable<Parameters<typeof createApp>[0]> = {
    now: () => state.now,
    rng: Math.random,
    sleep: async (ms) => {
      state.sleeps.push(ms);
      state.now = new Date(state.now.getTime() + ms + state.oversleepMs);
    },
    fetch: async (url, init) => {
      state.requests.push({ url, method: init?.method ?? "GET", init });
      return state.respond(url, init?.method ?? "GET");
    },
  };
  const app = createApp(boundary);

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
    while (pending.length) await Promise.all(pending.splice(0));
    return json;
  }

  /** 遅延応答なら、後から表示された内容を data に入れて返す */
  async function sendAndSettle(interaction: object): Promise<any> {
    const token = `token-${crypto.randomUUID()}`;
    const message = await send({ ...interaction, token });
    const body = state.requests.filter((r) => r.url.includes(token)).at(-1)?.init?.body;
    if (typeof body !== "string") return message;
    const { flags: _, ...data } = JSON.parse(body);
    return { ...message, data: { ...message.data, ...data } };
  }

  interface Who {
    guild?: string;
    user?: string;
    roles?: string[];
    permissions?: string;
  }
  interface AdminClick {
    values?: string[];
    who?: Who;
    data?: object;
    /** 常設パネルのボタンか（既定は本人だけに見える操作画面） */
    panel?: boolean;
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
      await d1.batch(["guild_departures", "pack_confirmations", "panels", "panel_posts", "alert_mentions", "guild_settings", "quiz_sessions", "gates", "questions", "quiz_packs"].map((t) => d1.prepare(`DELETE FROM ${t}`)));
      state.now = new Date("2026-01-01T00:00:00Z");
      state.requests = [];
      state.sleeps = [];
      state.oversleepMs = 0;
      state.respond = defaultRespond;
    },
    advance(seconds: number) {
      state.now = new Date(state.now.getTime() + seconds * 1000);
    },
    /** 定期整理を実行する */
    scheduled: () => runScheduled(env, state.now, boundary),
    /** 開始パネルの確認を実行する */
    checkPanels: () => runPanelCheck(env, boundary),
    /** 退出したサーバーの確認を実行する */
    checkGuilds: () => runGuildCheck(env, boundary),
    setup(who: Who = {}) {
      return send({ ...base({ permissions: MANAGE_GUILD, ...who }), type: 2, data: { type: 1, name: "setup" } });
    },
    /** 管理画面の操作 */
    admin(customId: string, { values, who = {}, data = {}, panel = false }: AdminClick = {}) {
      return sendAndSettle({
        ...base({ permissions: MANAGE_GUILD, ...who }),
        type: 3,
        message: { flags: panel ? 0 : 64 },
        data: { custom_id: customId, component_type: values ? 3 : 2, ...(values && { values }), ...data },
      });
    },
    submit(customId: string, fields: Record<string, string | string[]>, resolved: object = {}, who: Who = {}) {
      const types: Record<string, number> = { title: 4, description: 4, role: 6, remove: 6, file: 19, threshold: 4 };
      return (customId === "admin:import" ? send : sendAndSettle)({
        ...base({ permissions: MANAGE_GUILD, ...who }),
        type: 5,
        data: {
          custom_id: customId,
          resolved,
          components: Object.entries(fields).map(([name, value]) => ({
            type: 18,
            component: { type: types[name], custom_id: name, ...(Array.isArray(value) ? { values: value } : { value }) },
          })),
        },
      });
    },
    submitGate(customId: string, fields: Record<string, string | string[]> = {}, who: Who = {}, role: object = {}) {
      return this.submit(
        customId,
        { title: "Gate", description: "", role: [ROLE], ...fields },
        { roles: { [ROLE]: { id: ROLE, managed: false, permissions: "0", ...role } } },
        who,
      );
    },
    /** テスト用のゲートを直接作成する。すでにあれば変更する。 */
    async createGate(changes: GateChanges = {}) {
      const db = createDb(d1);
      const gate =
        (await db.query.gates.findFirst()) ??
        (await createGate(db, GUILD, { title: "Gate", description: null, roleId: ROLE }, state.now));
      return updateGate(db, gate, { rules: rules("builtin:math=2"), ...changes }, state.now);
    },
    /** `message` を省略すると、本人だけに見えるメッセージのボタンとして扱う */
    click(customId: string, who: Who = {}, values?: string[], message: object = { flags: 64 }) {
      return sendAndSettle({
        ...base(who),
        type: 3,
        message,
        data: values
          ? { custom_id: customId, component_type: 3, values }
          : { custom_id: customId, component_type: 2 },
      });
    },
    async gateId(): Promise<string> {
      return (await d1.prepare("SELECT id FROM gates LIMIT 1").first<string>("id"))!;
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
    /** 提出前の画面から、最終提出する */
    submitQuiz(message: any, who: Who = {}) {
      const ids = (message.data.components ?? []).flatMap((r: any) => r.components).map((c: any) => c.custom_id as string);
      const id = ids.find((i: string) => i.startsWith("quiz:submit:"));
      if (!id) throw new Error("The quiz cannot be submitted from this screen");
      return this.click(id, who);
    },
    /** 残りの問題すべてに答えて、最終提出する */
    async finish(message: any, correct: boolean, who: Who = {}) {
      let current = message;
      while (/^quiz:(ans|sel):/.test(current.data.components?.[0]?.components[0].custom_id ?? "")) {
        current = await this.answer(current, correct, who);
      }
      return this.submitQuiz(current, who);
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
