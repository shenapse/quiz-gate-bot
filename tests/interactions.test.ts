import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, GUILD, OTHER_GUILD, question, ROLE, USER, type Harness } from "./helpers";

let h: Harness;
beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h = await createHarness();
});
afterAll(() => h.dispose());
beforeEach(() => h.reset());

const EPHEMERAL = 64;
const text = (message: any): string => JSON.stringify(message.data);
const sessions = async () =>
  (await h.d1.prepare("SELECT * FROM quiz_sessions ORDER BY started_at").all<Record<string, any>>()).results;

describe("HTTP routing", () => {
  it("answers PING", async () => {
    expect(await h.send({ type: 1 })).toEqual({ type: 1 });
  });

  it("rejects missing, malformed and mismatched signatures", async () => {
    const body = JSON.stringify({ type: 1 });
    expect((await h.app.request("/interactions", { method: "POST", body }, h.env)).status).toBe(401);
    expect((await h.post(body, { "X-Signature-Ed25519": "zz" })).status).toBe(401);
    expect((await h.post(body, { "X-Signature-Ed25519": "00".repeat(64) })).status).toBe(401);
    expect((await h.post(body, { "X-Signature-Timestamp": "1700000001" })).status).toBe(401);
  });

  it("rejects invalid JSON and unsupported interaction types", async () => {
    expect((await h.post("{")).status).toBe(400);
    expect((await h.post(JSON.stringify({ type: 5 }))).status).toBe(400);
  });

  it("requires MANAGE_GUILD even if Discord lets the command through", async () => {
    expect(text(await h.admin("packs", {}, { permissions: "0" }))).toContain("権限が必要");
    expect(text(await h.admin("packs", {}, { permissions: "8" }))).not.toContain("権限が必要");
  });

  it("reports unknown components without failing", async () => {
    expect(await h.click("other:thing")).toMatchObject({ type: 4, data: { flags: EPHEMERAL } });
  });
});

describe("/quiz-admin import", () => {
  const yaml = `slug: mine\nname: Mine\nquestions:\n  - {key: q, category: Math, type: single, prompt: p, choices: [{id: a, label: A}, {id: b, label: B}], answers: [a]}`;
  const reported = () => JSON.parse(h.state.requests.at(-1)!.init!.body as string).content as string;

  it("imports an attachment into the calling guild only", async () => {
    h.state.respond = (url) => (url.startsWith("https://cdn") ? new Response(yaml) : Response.json({}));
    const response = await h.admin("import", { file: "1" }, {}, {
      attachments: { 1: { id: "1", filename: "mine.yml", url: "https://cdn.discordapp.com/mine.yml" } },
    });
    expect(response).toEqual({ type: 5, data: { flags: EPHEMERAL } });
    expect(h.state.requests.at(-1)!.url).toContain("/webhooks/app/interaction-token/messages/@original");
    expect(reported()).toContain("登録しました");
    expect(text(await h.admin("packs"))).toContain("mine");
    expect(text(await h.admin("packs", {}, { guild: OTHER_GUILD }))).not.toContain("mine");
  });

  it("imports from a URL and records where it came from", async () => {
    h.state.respond = (url) => (url.startsWith("https://example") ? new Response(yaml) : Response.json({}));
    await h.admin("import", { url: "https://example.com/quiz.yaml" });
    expect(await h.d1.prepare("SELECT guild_id, source_url FROM quiz_packs").first()).toEqual({
      guild_id: GUILD,
      source_url: "https://example.com/quiz.yaml",
    });
  });

  it("reports validation, download and size errors without writing", async () => {
    const cases: [Response, string][] = [
      [new Response("slug: x"), "問題があります"],
      [new Response("", { status: 404 }), "HTTP 404"],
      [new Response("x".repeat(600 * 1024)), "大きすぎます"],
    ];
    for (const [download, message] of cases) {
      h.state.respond = (url) => (url.startsWith("https://example") ? download : Response.json({}));
      await h.admin("import", { url: "https://example.com/quiz.yaml" });
      expect(reported()).toContain(message);
    }
    expect(await h.d1.prepare("SELECT count(*) AS n FROM quiz_packs").first("n")).toBe(0);
  });

  it("requires exactly one https source", async () => {
    expect(text(await h.admin("import"))).toContain("どちらか一方");
    expect(text(await h.admin("import", { file: "1", url: "https://example.com" }))).toContain("どちらか一方");
    expect(text(await h.admin("import", { url: "http://example.com/a.json" }))).toContain("https");
    expect(h.state.requests).toHaveLength(0);
  });
});

describe("/quiz-admin gates", () => {
  beforeEach(() => h.seed([question("1"), question("2")]));

  it("creates with defaults, then updates only the given options", async () => {
    await h.createGate({ cooldown_seconds: 30, description: "desc" });
    const id = await h.gateId();
    await h.createGate({ title: "Renamed", pass_threshold: 80 });
    expect(await h.d1.prepare("SELECT * FROM gates").first()).toMatchObject({
      id,
      title: "Renamed",
      description: "desc",
      cooldown_seconds: 30,
      pass_type: "percentage",
      pass_threshold: 80,
      shuffle_questions: 1,
      show_explanations: 0,
    });
  });

  it("warns when a gate cannot currently be filled", async () => {
    expect(text(await h.createGate({ rules: "builtin:math=3" }))).toContain("不足");
    expect(text(await h.start())).toContain("不足");
    expect(await sessions()).toHaveLength(0);
  });

  it("rejects roles that cannot or should not be granted", async () => {
    expect(text(await h.createGate({}, {}, { managed: true }))).toContain("指定できません");
    expect(text(await h.createGate({}, {}, { permissions: "8" }))).toContain("持っていない管理権限");
    expect(text(await h.createGate({}, { permissions: "8" }, { permissions: "8" }))).toContain("保存しました");
  });

  it("scopes list, delete and panels to the guild", async () => {
    await h.createGate();
    const other = { guild: OTHER_GUILD };
    expect(text(await h.admin("gate-list", {}, other))).toContain("まだありません");
    expect(text(await h.admin("gate-delete", { slug: "gate" }, other))).toContain("見つかりません");
    expect(text(await h.start(other))).toContain("利用できません");

    const panel = await h.admin("panel-post", { slug: "gate" });
    expect(panel.data.flags).toBeUndefined();
    expect(panel.data.components[0].components[0]).toMatchObject({
      label: "クイズを開始",
      custom_id: `quiz:start:${await h.gateId()}`,
    });
    expect(text(await h.admin("gate-list"))).toContain("builtin:math=2");
    expect(text(await h.admin("gate-delete", { slug: "gate" }))).toContain("削除しました");
    expect(text(await h.admin("gate-list"))).toContain("まだありません");
  });

  it("lists categories by source", async () => {
    expect(text(await h.admin("categories"))).toContain("builtin:math");
    expect(text(await h.admin("categories", { source: "guild" }))).toContain("該当するカテゴリはありません");
  });
});

describe("taking a quiz", () => {
  beforeEach(async () => {
    await h.seed([question("1"), question("2")]);
    await h.createGate();
  });

  it("stops immediately for members who already have the role", async () => {
    const message = await h.start({ roles: [ROLE] });
    expect(message).toMatchObject({ type: 4, data: { content: "すでに認証済みです。", flags: EPHEMERAL } });
    expect(await sessions()).toHaveLength(0);
  });

  it("updates one ephemeral message through to the pass and grants the role", async () => {
    const first = await h.start();
    expect(first).toMatchObject({ type: 4, data: { flags: EPHEMERAL } });
    const second = await h.answer(first, true);
    expect(second.type).toBe(7);
    expect(text(second)).toContain("問題 2 / 2");
    expect(h.grants()).toHaveLength(0);

    const result = await h.answer(second, true);
    expect(result.type).toBe(7);
    expect(text(result)).toContain("合格");
    expect(text(result)).toContain("2 / 2");
    expect(text(result)).not.toContain("because");
    expect(h.grants()).toHaveLength(1);
    expect(h.grants()[0]!.url).toBe(`https://discord.com/api/v10/guilds/${GUILD}/members/${USER}/roles/${ROLE}`);
    expect(h.grants()[0]!.init!.headers).toMatchObject({ Authorization: "Bot test-token" });
  });

  it("enforces the cooldown after a failure, per user", async () => {
    const result = await h.finish(await h.start(), false);
    expect(text(result)).toContain("不合格");
    expect(h.grants()).toHaveLength(0);

    h.advance(599);
    expect(text(await h.start())).toContain("まだ再挑戦できません");
    expect(text(await h.start({ user: "200000000000000002" }))).toContain("問題 1 / 2");
    h.advance(1);
    expect(text(await h.start())).toContain("問題 1 / 2");
  });

  it("passes at the percentage threshold", async () => {
    await h.createGate({ pass_threshold: 50 });
    const second = await h.answer(await h.start(), false);
    expect(text(await h.answer(second, true))).toContain("🎉 合格");
  });

  it("shows explanations only when the gate allows it", async () => {
    await h.createGate({ show_explanations: true });
    const result = text(await h.finish(await h.start(), false));
    expect(result).toContain("because 1");
    expect(result).toContain("because 2");
  });

  it("resumes an unfinished attempt instead of drawing new questions", async () => {
    const second = await h.answer(await h.start(), true);
    const resumed = await h.start();
    expect(resumed.data.embeds).toEqual(second.data.embeds);
    expect(await sessions()).toHaveLength(1);

    h.advance(1);
    await h.createGate({ title: "Changed" });
    expect(text(await h.start())).toContain("問題 1 / 2");
    expect(await sessions()).toHaveLength(1);
  });

  it("creates one attempt when the panel is clicked concurrently", async () => {
    const messages = await Promise.all([h.start(), h.start(), h.start()]);
    for (const message of messages) expect(text(message)).toContain("問題 1 / 2");
    expect(await sessions()).toHaveLength(1);
  });

  it("counts a double click once and ignores stale buttons", async () => {
    const first = await h.start();
    const id = first.data.components[0].components[0].custom_id;
    const messages = await Promise.all([h.click(id), h.click(id)]);
    for (const message of messages) expect(text(message)).toContain("問題 2 / 2");
    expect(text(await h.click(id))).toContain("問題 2 / 2");
    expect((await sessions())[0]!.current_index).toBe(1);
  });

  it("does not let anyone else answer, and rejects unknown choices", async () => {
    const first = await h.start();
    const id: string = first.data.components[0].components[0].custom_id;
    expect(text(await h.click(id, { user: "200000000000000002" }))).toContain("無効");
    expect(text(await h.click(id, { guild: OTHER_GUILD }))).toContain("無効");
    expect(text(await h.click(id.replace(/\d+$/, "9")))).toContain("正しくありません");
    expect((await sessions())[0]!.current_index).toBe(0);
  });

  it("explains a failed role grant and allows retrying it", async () => {
    h.state.respond = () => Response.json({ code: 50013 }, { status: 403 });
    const failed = await h.finish(await h.start(), true);
    expect(text(failed)).toContain("ロールの管理");
    const retry = failed.data.components.at(-1).components[0].custom_id;
    expect(retry).toMatch(/^quiz:grant:/);

    h.state.respond = () => new Response(null, { status: 204 });
    const granted = await h.click(retry);
    expect(text(granted)).toContain("を付与しました");
    expect(granted.data.components).toEqual([]);
    expect(h.grants()).toHaveLength(2);
  });

  it("does not grant through the retry button after a failed quiz", async () => {
    await h.finish(await h.start(), false);
    await h.click(`quiz:grant:${(await sessions())[0]!.id}`);
    expect(h.grants()).toHaveLength(0);
  });
});

describe("question rendering", () => {
  const choices = (n: number, label = (i: number) => `L${i}`) =>
    Array.from({ length: n }, (_, i) => ({ id: `c${i}`, label: label(i) }));
  const start = async (extra: object) => {
    await h.seed([question("1", "math", { answers: ["c0"], ...extra })]);
    await h.createGate({ rules: "builtin:math=1", shuffle_choices: false });
    return h.start();
  };

  it("uses buttons up to 5 choices and a select menu beyond that", async () => {
    expect((await start({ choices: choices(5) })).data.components[0].components.map((c: any) => c.type)).toEqual([2, 2, 2, 2, 2]);
    await h.reset();
    expect((await start({ choices: choices(6) })).data.components[0].components[0]).toMatchObject({
      type: 3,
      min_values: 1,
      max_values: 1,
    });
  });

  it("uses a multi-select for multiple choice and scores the whole set", async () => {
    const message = await start({ type: "multiple", choices: choices(4), answers: ["c0", "c2"] });
    const select = message.data.components[0].components[0];
    expect(select).toMatchObject({ type: 3, min_values: 1, max_values: 4 });
    expect(text(await h.click(select.custom_id, {}, ["2", "0"]))).toContain("🎉 合格");
  });

  it("numbers choices whose labels do not fit on a button", async () => {
    const message = await start({ choices: choices(2, (i) => `${i}`.repeat(90)) });
    expect(message.data.components[0].components.map((c: any) => c.label)).toEqual(["1", "2"]);
    expect(message.data.embeds[0].description).toContain("0".repeat(90));
  });
});

describe("admin previews", () => {
  beforeEach(async () => {
    await h.seed([question("1", "math/algebra"), question("2", "math/geometry")]);
    await h.createGate();
  });

  it("previews a gate despite cooldown and role, without side effects", async () => {
    await h.finish(await h.start(), false);
    const who = { roles: [ROLE] };
    for (let i = 0; i < 2; i++) {
      const result = await h.finish(await h.admin("preview-gate", { slug: "gate" }, who), true, who);
      expect(text(result)).toContain("プレビュー");
      expect(text(result)).toContain("because 1");
      expect(text(result)).not.toContain("quiz:grant");
    }
    expect(h.grants()).toHaveLength(0);
    // 本番の待機時間はそのまま
    expect(text(await h.start())).toContain("まだ再挑戦できません");
  });

  it("does not start a cooldown or occupy the real attempt", async () => {
    await h.finish(await h.admin("preview-gate", { slug: "gate" }), false);
    await h.admin("preview-gate", { slug: "gate" });
    expect(text(await h.start())).toContain("問題 1 / 2");
    expect((await sessions()).filter((s) => !s.is_preview)).toHaveLength(1);
  });

  it("previews a category with as many questions as exist", async () => {
    const message = await h.admin("preview-category", { source: "builtin", category: "Math" });
    expect(message.data.flags).toBe(EPHEMERAL);
    expect(text(message)).toContain("問題 1 / 2");
    const result = await h.finish(message, true);
    expect(text(result)).toContain("because 2");
    expect(h.grants()).toHaveLength(0);
    expect((await sessions())[0]).toMatchObject({ gate_id: null, is_preview: 1, preview_label: "builtin:math" });

    const one = await h.admin("preview-category", { source: "builtin", category: "math", count: 1 });
    expect(text(one)).toContain("問題 1 / 1");
    expect(text(await h.admin("preview-category", { source: "guild", category: "math" }))).toContain("問題がありません");
  });

  it("pages through long explanations within Discord's limits", async () => {
    await h.seed(Array.from({ length: 10 }, (_, i) => question(`l${i}`, "long", { explanation: `e${i} `.repeat(300) })), { slug: "long" });
    let message = await h.finish(await h.admin("preview-category", { source: "builtin", category: "long", count: 10 }), true);
    let seen = "";
    for (let page = 0; page < 20; page++) {
      for (const embed of message.data.embeds) expect(embed.description.length).toBeLessThanOrEqual(4096);
      seen += text(message);
      const next = message.data.components[0].components[1];
      if (next.disabled) break;
      message = await h.click(next.custom_id);
    }
    for (let i = 0; i < 10; i++) expect(seen).toContain(`prompt l${i}`);
  });
});
