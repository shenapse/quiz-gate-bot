import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseQuizPack } from "../src/quiz/format";
import { categoryKey } from "../src/quiz/rules";
import { createDb } from "../src/db/client";
import { createGate, updateGate } from "../src/services/gates";
import { startGateSession, submitAnswer } from "../src/services/sessions";
import { createHarness, defaultRespond, GUILD, isWebhook, MANAGE_GUILD, OTHER_GUILD, question, ROLE, rules, upsertPack, USER, type Harness } from "./helpers";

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
    expect((await h.post(JSON.stringify({ type: 4 }))).status).toBe(400);
  });

  it("reports unknown components without failing", async () => {
    expect(await h.click("other:thing")).toMatchObject({ type: 4, data: { flags: EPHEMERAL } });
  });
});

const components = (message: any): any[] => (message.data.components ?? []).flatMap((r: any) => r.components);
const byId = (message: any, id: string) => components(message).find((c) => c.custom_id === id);
const labels = (message: any) => components(message).map((c) => c.label);

describe("admin panel", () => {
  it("is posted publicly by /setup, for managers only", async () => {
    const panel = await h.setup();
    expect(panel.type).toBe(4);
    expect(panel.data.flags).toBeUndefined();
    expect(components(panel)).toHaveLength(7);
    expect(text(await h.setup({ permissions: "0" }))).toContain("Manage Server permission");
    expect(components(await h.setup({ permissions: "8" }))).toHaveLength(7);
  });

  it("rejects every control for members without MANAGE_GUILD", async () => {
    await h.createGate();
    const who = { permissions: "0" };
    const id = await h.gateId();
    for (const { custom_id } of components(await h.setup())) {
      expect(text(await h.admin(custom_id, { who, panel: true }))).toContain("Manage Server permission");
    }
    expect(text(await h.admin(`admin:confirm-delete:${id}`, { who }))).toContain("Manage Server permission");
    expect(text(await h.submitGate(`admin:edit:${id}`, { title: "x" }, who))).toContain("Manage Server permission");
    expect(await h.d1.prepare("SELECT title FROM gates").first("title")).toBe("Gate");
  });

  it("opens private screens from the panel and updates them in place afterwards", async () => {
    expect(await h.admin("admin:gates:0", { panel: true })).toMatchObject({ type: 4, data: { flags: EPHEMERAL } });
    expect((await h.admin("admin:gates:0")).type).toBe(7);
  });

  it("lists packs and categories", async () => {
    await h.seed([question("1", "math/algebra")]);
    expect(text(await h.admin("admin:packs"))).toContain("1 question");
    expect(text(await h.admin("admin:categories"))).toContain("math/algebra");
  });
});

describe("quiz import form", () => {
  const yaml = `slug: mine\nname: Mine\nquestions:\n  - {key: q, category: Math, type: single, prompt: p, choices: [{id: a, label: A}, {id: b, label: B}], answers: [a]}`;
  const reported = () => JSON.parse(h.state.requests.at(-1)!.init!.body as string).content as string;
  const upload = (filename = "mine.yml") =>
    h.submit("admin:import", { file: ["1"] }, { attachments: { 1: { id: "1", filename, url: `https://cdn.discordapp.com/${filename}` } } });
  const serve = (download: Response) => {
    h.state.respond = (url) => (url.startsWith("https://cdn") ? download : Response.json({}));
  };

  it("asks for a file", async () => {
    const modal = await h.admin("admin:import", { panel: true });
    expect(modal).toMatchObject({ type: 9, data: { custom_id: "admin:import" } });
    expect(modal.data.components[0].component).toMatchObject({ type: 19, custom_id: "file" });
  });

  it("imports into the calling guild only", async () => {
    serve(new Response(yaml));
    expect(await upload()).toEqual({ type: 5, data: { flags: EPHEMERAL } });
    expect(h.state.requests.at(-1)!.url).toContain("/webhooks/app/interaction-token/messages/@original");
    expect(reported()).toContain("Saved quiz pack");
    expect(text(await h.admin("admin:packs"))).toContain("mine");
    expect(text(await h.admin("admin:packs", { who: { guild: OTHER_GUILD } }))).not.toContain("mine");
  });

  it("reports validation, download and size errors without writing", async () => {
    const cases: [Response, string][] = [
      [new Response("slug: x"), "was not saved"],
      [new Response("", { status: 404 }), "HTTP 404"],
      [new Response("x".repeat(600 * 1024)), "too large"],
    ];
    for (const [download, message] of cases) {
      serve(download);
      await upload();
      expect(reported()).toContain(message);
    }
    expect(await h.d1.prepare("SELECT count(*) AS n FROM quiz_packs").first("n")).toBe(0);
  });

  it("rejects missing and unsupported files", async () => {
    expect(text(await upload("quiz.txt"))).toContain("Supported file types");
    expect(text(await h.submit("admin:import", { file: ["1"] }))).toContain("Could not get the file");
    expect(h.state.requests).toHaveLength(0);
  });
});

describe("guild quiz packs", () => {
  const packId = (slug = "mine", guild = GUILD) =>
    h.d1.prepare("SELECT id FROM quiz_packs WHERE slug = ? AND guild_id = ?").bind(slug, guild).first<string>("id");
  const count = () => h.d1.prepare("SELECT count(*) AS n FROM questions").first<number>("n");
  const strongRole = () => {
    h.state.respond = (url) =>
      url.startsWith("https://cdn")
        ? new Response(JSON.stringify({ slug: "easy", name: "Easy", questions: [question("e", "math/sub")] }))
        : url.includes("/roles/")
          ? Response.json({ id: ROLE, permissions: "4" })
          : url.endsWith("/roles")
            ? Response.json([{ id: ROLE, permissions: "4" }])
          : Response.json({});
  };
  const upload = (who = {}) =>
    h.submit("admin:import", { file: ["1"] }, { attachments: { 1: { id: "1", filename: "e.json", url: "https://cdn.discordapp.com/e.json" } } }, who);
  beforeEach(async () => {
    await h.seed([question("1"), question("2", "math", { enabled: false })], { slug: "mine", guildId: GUILD });
    await h.createGate({ rules: rules("guild:math=1") });
  });

  it("does not let managers change the questions behind a role above their own permissions", async () => {
    const id = await packId();
    strongRole();
    await upload();
    expect(h.state.requests.at(-1)!.init!.body).toContain("permissions that you do not have");
    expect(text(await h.admin(`admin:delete-pack:${id}`))).toContain("permissions that you do not have");
    expect(await count()).toBe(2);

    await upload({ permissions: "8" });
    expect(h.state.requests.at(-1)!.init!.body).toContain("Saved quiz pack");
    const who = { permissions: "8" };
    const confirm = components(await h.admin(`admin:delete-pack:${id}`, { who }))[0].custom_id;
    expect(text(await h.admin(confirm, { who }))).toContain("Deleted");
  });

  it("lists only this server's packs for management and deletes after confirmation", async () => {
    await h.seed([question("b")], { slug: "shared" });
    const id = (await packId())!;
    const list = await h.admin("admin:packs");
    expect(byId(list, "admin:open-pack").options.map((o: any) => o.value)).toEqual([id]);
    expect(labels(await h.admin("admin:open-pack", { values: [id] }))).toEqual(["Download", "Delete", "Back to list"]);

    const confirm = await h.admin(`admin:delete-pack:${id}`);
    expect(text(confirm)).toContain("cannot be started after this");
    expect(await count()).toBe(3);
    // 旧バージョンの確認ボタンは、確認からやり直す
    expect(text(await h.admin(`admin:confirm-delete-pack:${id}`))).toContain("Delete quiz pack");
    expect(await count()).toBe(3);
    expect(text(await h.admin(components(await h.admin(`admin:delete-pack:${id}`))[0].custom_id))).toContain("Deleted quiz pack");
    expect(await count()).toBe(1);
  });

  it("keeps other servers' and built-in packs out of reach", async () => {
    await h.seed([question("b")], { slug: "shared" });
    const builtin = await h.d1.prepare("SELECT id FROM quiz_packs WHERE guild_id IS NULL").first<string>("id");
    for (const [id, who] of [[await packId(), { guild: OTHER_GUILD }], [builtin, {}]] as const) {
      for (const action of ["pack", "download", "delete-pack", "confirm-delete-pack"]) {
        expect(text(await h.admin(`admin:${action}:${id}`, { who }))).toContain("not found");
      }
    }
    expect(await count()).toBe(3);
    expect(h.state.requests.filter((r) => !isWebhook(r.url))).toHaveLength(0);
  });

  it("downloads a file that uploads back to the same questions", async () => {
    await h.seed(
      [
        question("1", "math", { prompt: "1.50: true\n  # not a comment", explanation: null }),
        question("null", "数学/代数", { enabled: false, difficulty: "Year 9" }),
      ],
      { slug: "mine", guildId: GUILD, description: "- yes" },
    );
    const snapshot = async () =>
      (await h.d1.prepare("SELECT * FROM questions ORDER BY question_key").all()).results;
    const before = await snapshot();

    expect(await h.admin(`admin:download:${await packId()}`)).toEqual({ type: 5, data: { flags: EPHEMERAL } });
    const form = h.state.requests.at(-1)!.init!.body as FormData;
    const file = form.get("files[0]") as File;
    expect(file.name).toBe("mine.yaml");
    const parsed = parseQuizPack(await file.text(), "yaml");
    expect(parsed.description).toBe("- yes");
    await upsertPack(h.d1, parsed, { guildId: GUILD });
    expect(await snapshot()).toEqual(before);
  });
});

describe("gate management", () => {
  const CHANNEL = "400000000000000001";
  const gate = () => h.d1.prepare("SELECT * FROM gates").first<Record<string, any>>();
  const post = async (permissions = "3072") =>
    h.admin(`admin:channel:${await h.gateId()}`, {
      values: [CHANNEL],
      data: { component_type: 8, resolved: { channels: { [CHANNEL]: { id: CHANNEL, permissions } } } },
    });
  beforeEach(() => h.seed([question("1"), question("2")]));

  it("goes from the form to a posted panel using only the offered controls", async () => {
    expect((await h.admin("admin:new", { panel: true })).data.components).toHaveLength(4);
    const draft = await h.submitGate("admin:new", { title: " 入会 ", description: "desc" });
    const id = await h.gateId();
    expect(draft).toMatchObject({ type: 4, data: { flags: EPHEMERAL } });
    expect(text(draft)).toContain("Draft");
    // 作成中の画面から始まり、途中で閉じても通常の管理画面から続けられる
    expect(byId(draft, `setup:conditions:${id}`).disabled).toBe(true);
    expect(byId(await h.admin(`admin:gate:${id}`), `admin:post:${id}`).disabled).toBe(true);
    expect(text(await h.start())).toContain("be started right now");
    expect(text(await post())).toContain("Set up **Questions** first");

    const categories = await h.admin(`admin:rules:${id}:0`);
    const category = byId(categories, `admin:category:${id}`);
    const counts = await h.admin(category.custom_id, { values: [category.options[0].value] });
    const count = components(counts)[0];
    expect(count.options.map((o: any) => o.value)).toEqual(["1", "2"]);
    expect(text(await h.admin(count.custom_id, { values: ["2"] }))).toContain("2 / 50");

    const ready = await h.admin(`admin:gate:${id}`);
    expect(byId(ready, `admin:post:${id}`).disabled).toBe(false);
    expect(components(await h.admin(`admin:post:${id}`))[0].type).toBe(8);
    expect(text(await post())).toContain("Posted the start panel");
    const request = h.state.requests.filter((r) => !isWebhook(r.url)).at(-1)!;
    expect(request).toMatchObject({ method: "POST", url: `https://discord.com/api/v10/channels/${CHANNEL}/messages` });
    const body = JSON.parse(request.init!.body as string);
    expect(body.embeds[0].title).toBe("入会");
    for (const line of ["desc\n\n", `<@&${ROLE}>`, "**Questions:** 2", "**To pass:** All correct", "**Wait before retrying:** 10 minutes"]) {
      expect(body.embeds[0].description).toContain(line);
    }
    expect(body.components[0].components[0].custom_id).toBe(`quiz:start:${id}`);
    expect(text(await h.start())).toContain("Question 1 / 2");
  });

  it("edits the basic settings, keeping everything else", async () => {
    await h.createGate({ cooldownSeconds: 30, description: "desc" });
    const id = await h.gateId();
    const modal = await h.admin(`admin:edit:${id}`);
    expect(modal.data.components.map((c: any) => c.component.value ?? c.component.default_values?.[0].id)).toEqual(["Gate", "desc", ROLE, undefined]);
    expect(modal.data.custom_id).toBe(`admin:edit:${id}:2`);
    expect((await h.submitGate(`admin:edit:${id}`, { title: "Renamed" })).type).toBe(6);
    expect(await gate()).toMatchObject({ id, title: "Renamed", description: null, cooldown_seconds: 30 });
    expect(text(await h.submitGate(`admin:edit:${id}`, { title: "  " }))).toContain("Enter a title");
  });

  it("saves conditions as they are selected and rejects made-up values", async () => {
    await h.createGate({ cooldownSeconds: 90 });
    const id = await h.gateId();
    const screen = await h.admin(`admin:conditions:${id}`);
    expect(byId(screen, `admin:cooldown:${id}`).options.find((o: any) => o.default)).toMatchObject({ value: "90" });

    await h.admin(`admin:pass:${id}`, { values: ["80"] });
    await h.admin(`admin:cooldown:${id}`, { values: ["0"] });
    await h.admin(`admin:flags:${id}`, { values: ["showExplanations"] });
    expect(await gate()).toMatchObject({
      pass_type: "percentage",
      pass_threshold: 80,
      cooldown_seconds: 0,
      shuffle_questions: 0,
      shuffle_choices: 0,
      show_explanations: 1,
    });
    await h.admin(`admin:pass:${id}`, { values: ["all"] });
    expect((await gate())!.pass_type).toBe("all");
    for (const value of ["0", "101", "-1", "x"]) {
      expect(text(await h.admin(`admin:pass:${id}`, { values: [value] }))).toContain("not valid");
    }
  });

  it("sets every kind of pass condition from its own screen, and shows it everywhere", async () => {
    await h.createGate();
    const id = await h.gateId();
    await post();
    const settings = await h.admin(`admin:conditions:${id}`);
    expect(settings.data.components.length).toBeLessThanOrEqual(5);
    expect(labels(settings)).toContain("Pass condition: All correct");
    const chosen = (screen: any) => components(screen).flatMap((c) => c.options ?? []).filter((o: any) => o.default).map((o: any) => o.label);

    const screen = await h.admin(`admin:pass-screen:${id}`);
    expect(chosen(screen)).toEqual(["All correct"]);
    // 候補は出題数まで
    expect(byId(screen, `admin:pass-count:${id}`).options.map((o: any) => o.label)).toEqual([
      "At least 1 correct answer",
      "At least 2 correct answers (all questions)",
    ]);
    const saved = await h.admin(`admin:pass-count:${id}`, { values: ["1"] });
    expect(text(saved)).toContain("Updated 1 start panel");
    expect(chosen(saved)).toEqual(["At least 1 correct answer"]);
    expect(await gate()).toMatchObject({ pass_type: "count", pass_threshold: 1 });
    const panel = h.state.requests.filter((r) => r.method === "PATCH" && r.url.includes("/channels/")).at(-1)!;
    expect(panel.init!.body).toContain("**To pass:** At least 1 correct answer");
    expect(text(await h.admin(`admin:gate:${id}`))).toContain("Pass condition: At least 1 correct answer");
    expect(text(await h.admin("admin:gates:0"))).toContain("2 questions • At least 1 correct answer");
    expect(labels(await h.admin(`admin:conditions:${id}`))).toContain("Pass condition: At least 1 correct answer");

    // 旧バージョンの設定の画面に残っているメニュー
    expect(chosen(await h.admin(`admin:pass:${id}`, { values: ["70"] }))).toEqual(["At least 70% correct"]);
    expect(chosen(await h.admin(`admin:pass:${id}`, { values: ["all"] }))).toEqual(["All correct"]);
    for (const value of ["0", "51", "-1", "1.5", "all", ""]) {
      expect(text(await h.admin(`admin:pass-count:${id}`, { values: [value] }))).toContain("not valid");
    }
    expect((await gate())!.pass_type).toBe("all");
  });

  it("offers numbers of correct answers up to the limit for a draft", async () => {
    await h.createGate({ rules: [], passType: "count", passThreshold: 33 });
    const { options } = byId(await h.admin(`admin:pass-screen:${await h.gateId()}`), `admin:pass-count:${await h.gateId()}`);
    expect(options.map((o: any) => o.value)).toEqual(["1", "2", "3", "5", "10", "15", "20", "25", "30", "33", "40", "50"]);
    expect(options.find((o: any) => o.default)).toMatchObject({ value: "33", label: "At least 33 correct answers" });
  });

  it("accepts any allowed number in the pass condition forms", async () => {
    await h.createGate({ passType: "percentage", passThreshold: 65 });
    const id = await h.gateId();
    const input = (modal: any) => modal.data.components[0].component;
    const percentage = await h.admin(`admin:enter-percentage:${id}`);
    const count = await h.admin(`admin:enter-count:${id}`);
    expect([percentage.type, count.type]).toEqual([9, 9]);
    // 種類が違う値は入れない
    expect([input(percentage).value, input(count).value]).toEqual(["65", undefined]);

    const enter = async (type: string, threshold: string, who = {}) =>
      h.submit(`admin:enter-${type}:${id}:${(await gate())!.revision}`, { threshold }, {}, who);
    for (const value of ["0", "51", "-1", "1.5", "x", " "]) expect(text(await enter("count", value))).toContain("whole number from 1 to 50.");
    for (const value of ["0", "101", "x"]) expect(text(await enter("percentage", value))).toContain("whole number from 1 to 100.");
    expect(text(await enter("count", "2", { permissions: "0" }))).toContain("Manage Server");
    expect(text(await enter("count", "2", { guild: OTHER_GUILD }))).toContain("not found");
    expect(await gate()).toMatchObject({ pass_type: "percentage", pass_threshold: 65, revision: 2 });

    const saved = await enter("count", " 2 ");
    expect(saved.type).toBe(6);
    expect(text(saved)).toContain("Current: At least 2 correct answers");
    expect(await gate()).toMatchObject({ pass_type: "count", pass_threshold: 2 });
    await enter("percentage", "100");
    expect(await gate()).toMatchObject({ pass_type: "percentage", pass_threshold: 100 });

    // 開いた後に変更されたフォーム
    for (const stale of [percentage, count]) {
      expect(text(await h.submit(stale.data.custom_id, { threshold: "1" }))).toContain("changed by someone else");
    }
    expect(text(await h.submit(`admin:enter-count:${id}`, { threshold: "1" }))).toContain("changed by someone else");
    expect((await gate())!.pass_threshold).toBe(100);
  });

  it("warns when more correct answers are needed than there are questions, and does not post the panel", async () => {
    await h.createGate({ passType: "count", passThreshold: 2 });
    const id = await h.gateId();
    const warning = "Nobody can pass: 2 correct answers needed, but the quiz has only 1 question.";
    expect(text(await h.admin(`admin:gate:${id}`))).not.toContain("Nobody can pass");
    const key = await categoryKey({ source: "builtin", category: "math" });
    expect(text(await h.admin(`admin:count:${id}:${key}`, { values: ["1"] }))).toContain(warning);
    expect(text(await h.admin(`admin:gate:${id}`))).toContain(warning);
    const screen = await h.admin(`admin:pass-screen:${id}`);
    expect(text(screen)).toContain(warning);
    expect(byId(screen, `admin:pass-count:${id}`).options.at(-1)).toMatchObject({ label: "At least 2 correct answers (more than the quiz has)", default: true });

    const refused = text(await post());
    expect(refused).toContain("The start panel was not posted");
    expect(refused).toContain(warning);
    expect(h.state.requests.filter((r) => r.url.endsWith(`/channels/${CHANNEL}/messages`))).toHaveLength(0);
    await h.admin(`admin:pass-count:${id}`, { values: ["1"] });
    expect(text(await post())).toContain("Posted the start panel");
  });

  it("changes and removes categories, even ones that no longer exist", async () => {
    await h.createGate({ rules: rules("builtin:gone=3, builtin:math=2") });
    const id = await h.gateId();
    expect(text(await h.admin(`admin:gate:${id}`))).toContain("Not enough");
    const key = await categoryKey({ source: "builtin", category: "gone" });
    const counts = await h.admin(`admin:category:${id}`, { values: [key] });
    expect(components(counts)[0].options.map((o: any) => o.value)).toEqual(["3", "0"]);
    await h.admin(`admin:count:${id}:${key}`, { values: ["0"] });
    expect(JSON.parse((await gate())!.rules_json)).toEqual(rules("builtin:math=2"));
    expect(text(await h.admin(`admin:gate:${id}`))).not.toContain("Not enough");
  });

  it("pages categories and stays within Discord's limits", async () => {
    const long = (i: number) => `${"x".repeat(180)}${String(i).padStart(2, "0")}`;
    await h.seed(Array.from({ length: 30 }, (_, i) => question(`l${i}`, long(i))), { slug: "long" });
    await h.createGate();
    const id = await h.gateId();
    const seen = new Set<string>();
    for (const page of [0, 1]) {
      const screen = await h.admin(`admin:rules:${id}:${page}`);
      const ids = components(screen).map((c) => c.custom_id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const customId of ids) expect(customId.length).toBeLessThanOrEqual(100);
      const { options } = byId(screen, `admin:category:${id}`);
      expect(options.length).toBeLessThanOrEqual(25);
      for (const option of options) {
        for (const value of [option.label, option.value, option.description]) expect(value.length).toBeLessThanOrEqual(100);
        seen.add(option.value);
      }
    }
    expect(seen.size).toBe(31);
    const last = [...seen].at(-1)!;
    for (const c of components(await h.admin(`admin:category:${id}`, { values: [last] }))) {
      expect(c.custom_id.length).toBeLessThanOrEqual(100);
    }
  });

  it("rejects roles that cannot or should not be granted", async () => {
    const create = (role: object, who = {}) => h.submitGate("admin:new", {}, who, role);
    expect(text(await create({ managed: true }))).toContain("cannot choose");
    // Administrator / Manage Roles / Ban Members / Manage Threads
    for (const permissions of ["8", "268435456", "4", "17179869184"]) {
      for (const who of [{}, { permissions: "8" }]) {
        expect(text(await create({ permissions }, who))).toContain("cannot give out a role with admin or moderation permissions");
      }
    }
    // Mention Everyone は、自分も持っている人だけが配布できる
    expect(text(await create({ permissions: "131072" }))).toContain("permissions that you do not have");
    expect(await gate()).toBeNull();
    expect(text(await create({ permissions: "131072" }, { permissions: "8" }))).toContain("Draft created");
  });

  it("freezes a gate whose role has become dangerous until its role is replaced", async () => {
    await h.createGate();
    const id = await h.gateId();
    const SAFE = "300000000000000002";
    const strong = { id: ROLE, managed: false, permissions: "8" };
    const safe = { id: SAFE, managed: false, permissions: "0" };
    h.state.respond = (url) => Response.json(url.endsWith("/roles") ? [strong, safe] : url.endsWith(ROLE) ? strong : safe);
    const admin = { permissions: "8" };
    for (const [who, message] of [[{}, "permissions that you do not have"], [admin, "cannot give out a role"]] as const) {
      expect(text(await h.admin(`admin:pass:${id}`, { values: ["50"], who }))).toContain(message);
      expect(text(await h.submitGate(`admin:edit:${id}`, {}, who))).toContain(message);
    }
    expect((await gate())!.revision).toBe(2);
    const resolved = { roles: { [SAFE]: { id: SAFE, managed: false, permissions: "0" } } };
    const repair = (who = {}) => h.submit(`admin:edit:${id}`, { title: "Gate", description: "", role: [SAFE] }, resolved, who);
    expect(text(await repair())).toContain("permissions that you do not have");
    expect((await gate())!.role_id).toBe(ROLE);
    expect(text(await repair(admin))).toContain("Saved");
    expect((await gate())!.role_id).toBe(SAFE);
    h.state.respond = () => new Response("", { status: 500 });
    expect(text(await h.admin(`admin:pass:${id}`, { values: ["50"] }))).toContain("nothing was done");
    expect((await gate())!.pass_type).toBe("all");

    h.state.respond = () => new Response("", { status: 404 });
    await h.admin(`admin:pass:${id}`, { values: ["60"] });
    expect((await gate())!.pass_threshold).toBe(60);
  });

  it("does not overwrite a change saved after the gate was read", async () => {
    const db = createDb(h.d1);
    const stale = await createGate(db, GUILD, { title: "Gate", description: null, roleId: ROLE }, h.state.now);
    expect(await updateGate(db, stale, { passThreshold: 90 }, h.state.now)).toMatchObject({ revision: 2 });
    expect(await updateGate(db, stale, { passThreshold: 50 }, h.state.now)).toBeUndefined();
    expect((await gate())!.pass_threshold).toBe(90);
  });

  it("explains why a panel cannot be posted", async () => {
    await h.createGate();
    expect(text(await post("1024"))).toContain("cannot write in");
    expect(h.state.requests.filter((r) => !isWebhook(r.url))).toHaveLength(0);
    h.state.respond = (url) => (url.includes("/channels/") ? Response.json({ code: 50001 }, { status: 403 }) : defaultRespond(url));
    expect(text(await post())).toContain("Send Messages");
  });

  it("confirms deletion and scopes everything to the guild", async () => {
    await h.createGate();
    const id = await h.gateId();
    const who = { guild: OTHER_GUILD };
    expect(text(await h.admin("admin:gates:0", { who }))).toContain("no gates yet");
    expect(text(await h.admin("admin:open", { values: [id], who }))).toContain("not found");
    expect(text(await h.admin(`admin:confirm-delete:${id}`, { who }))).toContain("not found");
    expect(text(await h.start(who))).toContain("no longer exists");

    expect(byId(await h.admin("admin:gates:0"), "admin:open").options[0].value).toBe(id);
    expect(labels(await h.admin(`admin:delete:${id}`))).toEqual(["Delete", "Cancel"]);
    expect(await gate()).not.toBeNull();
    expect(text(await h.admin(`admin:confirm-delete:${id}`))).toContain("Deleted");
    expect(await gate()).toBeNull();
  });
});

describe("taking a quiz", () => {
  beforeEach(async () => {
    await h.seed([question("1"), question("2")]);
    await h.createGate();
  });

  it("tells members who already have the role, then lets them practise without side effects", async () => {
    const who = { roles: [ROLE] };
    const first = await h.start(who);
    expect(first).toMatchObject({ type: 4, data: { flags: EPHEMERAL } });
    expect(first.data.content).toContain(`You already have <@&${ROLE}>`);
    expect(text(first)).toContain("Question 1 / 2");
    expect(text(first)).toContain("For fun");

    const failed = await h.finish(first, false, who);
    expect(failed.data.content).toBe("");
    expect(text(failed)).toContain("for fun, so no role");
    expect(text(failed)).not.toContain("because");
    const passed = await h.finish(await h.start(who), true, who);
    expect(text(passed)).toContain("🎉 Passed");
    expect(text(passed)).not.toContain("You have been given");
    expect(h.grants()).toHaveLength(0);

    // ロールを外されても、練習の不合格による待機はない
    const real = await h.start();
    expect(real.data.content).toBeUndefined();
    expect(text(real)).toContain("Question 1 / 2");
  });

  it("lets members with the role practise during a cooldown", async () => {
    await h.finish(await h.start(), false);
    expect(text(await h.start({ roles: [ROLE] }))).toContain("Question 1 / 2");
  });

  it("hides why a quiz cannot be started from the person taking it", async () => {
    await h.createGate({ rules: rules("builtin:math=3") });
    for (const who of [{}, { roles: [ROLE] }]) {
      const reply = text(await h.start(who));
      expect(reply).toContain("Please let a server admin know");
      expect(reply).not.toContain("Not enough");
    }
  });

  it("says so when resuming a partly answered attempt", async () => {
    await h.answer(await h.start(), true);
    expect((await h.start()).data.content).toBe("Picking up where you left off.");
  });

  it("updates one ephemeral message through to the pass and grants the role", async () => {
    const first = await h.start();
    expect(first).toMatchObject({ type: 4, data: { flags: EPHEMERAL } });
    const second = await h.answer(first, true);
    expect(second.type).toBe(7);
    expect(text(second)).toContain("Question 2 / 2");
    expect(h.grants()).toHaveLength(0);

    const check = await h.answer(second, true);
    expect(check.type).toBe(7);
    expect(text(check)).toContain("not submitted yet");
    expect(h.grants()).toHaveLength(0);

    const result = await h.submitQuiz(check);
    expect(result.type).toBe(6);
    expect(text(result)).toContain("Passed");
    expect(text(result)).toContain("2 / 2");
    expect(text(result)).not.toContain("because");
    expect(h.grants()).toHaveLength(1);
    expect(h.grants()[0]!.url).toBe(`https://discord.com/api/v10/guilds/${GUILD}/members/${USER}/roles/${ROLE}`);
    expect(h.grants()[0]!.init!.headers).toMatchObject({ Authorization: "Bot test-token" });
  });

  it("enforces the cooldown after a failure, per user", async () => {
    const result = await h.finish(await h.start(), false);
    expect(text(result)).toContain("Not passed");
    expect(h.grants()).toHaveLength(0);

    h.advance(599);
    expect(text(await h.start())).toContain("try this quiz again");
    expect(text(await h.start({ user: "200000000000000002" }))).toContain("Question 1 / 2");
    h.advance(1);
    expect(text(await h.start())).toContain("Question 1 / 2");
  });

  it("passes at the percentage threshold", async () => {
    await h.createGate({ passType: "percentage", passThreshold: 50 });
    const second = await h.answer(await h.start(), false);
    expect(text(await h.finish(second, true))).toContain("🎉 Passed");
  });

  it("passes at the required number of correct answers, and not below it", async () => {
    await h.createGate({ passType: "count", passThreshold: 1 });
    const failed = text(await h.finish(await h.start(), false));
    expect(failed).toContain("Not passed");
    expect(failed).toContain("To pass: At least 1 correct answer");
    h.advance(600);
    const second = await h.answer(await h.start(), false);
    expect(text(await h.finish(second, true))).toContain("🎉 Passed");
    expect(h.grants()).toHaveLength(1);
  });

  it("shows explanations only when the gate allows it", async () => {
    await h.createGate({ showExplanations: true });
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
    expect(text(await h.start())).toContain("Question 1 / 2");
    expect(await sessions()).toHaveLength(1);
  });

  it("creates one attempt when the panel is clicked concurrently", async () => {
    const messages = await Promise.all([h.start(), h.start(), h.start()]);
    for (const message of messages) expect(text(message)).toContain("Question 1 / 2");
    expect(await sessions()).toHaveLength(1);
  });

  it("counts a double click once and ignores stale buttons", async () => {
    const first = await h.start();
    const id = first.data.components[0].components[0].custom_id;
    const messages = await Promise.all([h.click(id), h.click(id)]);
    for (const message of messages) expect(text(message)).toContain("Question 2 / 2");
    expect(text(await h.click(id))).toContain("Question 2 / 2");
    expect((await sessions())[0]!.current_index).toBe(1);
  });

  it("does not let anyone else answer, and rejects unknown choices", async () => {
    const first = await h.start();
    const id: string = first.data.components[0].components[0].custom_id;
    expect(text(await h.click(id, { user: "200000000000000002" }))).toContain("attempt has ended");
    expect(text(await h.click(id, { guild: OTHER_GUILD }))).toContain("attempt has ended");
    expect(text(await h.click(id.replace(/\d+$/, "9")))).toContain("not valid");
    expect((await sessions())[0]!.current_index).toBe(0);
  });

  it("explains a failed role grant and allows retrying it", async () => {
    h.state.respond = (url) => (url.includes("/members/") ? Response.json({ code: 50013 }, { status: 403 }) : defaultRespond(url));
    const failed = await h.finish(await h.start(), true);
    expect(text(failed)).toContain("Manage Roles");
    const retry = failed.data.components.at(-1).components[0].custom_id;
    expect(retry).toMatch(/^quiz:grant:/);

    h.state.respond = defaultRespond;
    const granted = await h.click(retry);
    expect(text(granted)).toContain("You have been given");
    expect(granted.data.components).toEqual([]);
    expect(h.grants()).toHaveLength(2);
  });

  it("does not grant through the retry button after a failed quiz", async () => {
    await h.finish(await h.start(), false);
    await h.click(`quiz:grant:${(await sessions())[0]!.id}`);
    expect(h.grants()).toHaveLength(0);
  });
});

describe("stale attempts and earned roles", () => {
  const NEW_ROLE = "300000000000000002";
  const failGrant = () => {
    h.state.respond = (url) => (url.includes("/members/") ? new Response("", { status: 500 }) : defaultRespond(url));
  };
  const lastId = async () => (await sessions()).at(-1)!.id as string;
  beforeEach(async () => {
    await h.seed([question("1"), question("2")]);
    await h.createGate();
  });

  it("rejects answers once the gate has changed, even within the same millisecond", async () => {
    const second = await h.answer(await h.start(), true);
    await h.createGate({ passType: "percentage", passThreshold: 50 });
    expect(text(await h.answer(second, true))).toContain("attempt has ended");
    expect((await sessions())[0]).toMatchObject({ status: "in_progress", current_index: 1 });
    expect(h.grants()).toHaveLength(0);

    const restarted = await h.start();
    expect(text(restarted)).toContain("Question 1 / 2");
    expect(await sessions()).toHaveLength(1);
    expect(text(await h.finish(restarted, true))).toContain("🎉 Passed");
  });

  it("rejects answers from 24 hours after the start", async () => {
    const first = await h.start();
    h.advance(24 * 3600 - 1);
    const second = await h.answer(first, true);
    expect(text(second)).toContain("Question 2 / 2");
    h.advance(1);
    expect(text(await h.answer(second, true))).toContain("attempt has ended");
    expect(h.grants()).toHaveLength(0);
    expect((await h.start()).data.content).toBeUndefined();
  });

  it("applies the same limits to previews and practice", async () => {
    const who = { roles: [ROLE] };
    const messages = [await h.start(who), await h.admin(`admin:preview:${await h.gateId()}`)];
    await h.createGate();
    for (const message of messages) expect(text(await h.answer(message, true, who))).toContain("attempt has ended");

    const key = await categoryKey({ source: "builtin", category: "math" });
    const category = await h.admin(`admin:count:practice:${key}`, { values: ["2"] });
    h.advance(24 * 3600);
    expect(text(await h.answer(category, true))).toContain("attempt has ended");
  });

  it("rejects an answer when the gate changes between the check and the write", async () => {
    await h.createGate({ rules: rules("builtin:math=1") });
    const db = createDb(h.d1);
    const participant = { guildId: GUILD, userId: USER, roles: [] };
    const ctx = { db, now: () => h.state.now, rng: Math.random };
    const gate = (await db.query.gates.findFirst())!;
    const started = await startGateSession(ctx, participant, gate);
    if (started.kind !== "started") throw new Error(started.kind);
    const { id, questionsSnapshot } = started.session;
    const choice = questionsSnapshot[0]!.choices.findIndex((c) => c.id === "a");

    // 回答を書き込む SQL の直前に、別の管理者の変更を割り込ませる
    let interrupted = 0;
    const d1 = new Proxy(h.d1, {
      get(target, key) {
        if (key !== "prepare") return Reflect.get(target, key).bind(target);
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.startsWith('update "quiz_sessions"')) return statement;
          return {
            bind: (...params: unknown[]) => ({
              raw: async () => {
                interrupted++;
                await updateGate(db, gate, { roleId: NEW_ROLE }, h.state.now);
                return statement.bind(...params).raw();
              },
            }),
          };
        };
      },
    });
    const input = { sessionId: id, questionIndex: 0, choiceIndexes: [choice] };
    expect(await submitAnswer({ ...ctx, db: createDb(d1) }, participant, input)).toBeUndefined();
    expect(interrupted).toBe(1);
    expect((await sessions())[0]).toMatchObject({ status: "in_progress", role_id: null });
  });

  it("does not discard an attempt that is newer than the gate it was compared with", async () => {
    const db = createDb(h.d1);
    const old = (await db.query.gates.findFirst())!;
    await h.createGate({ title: "Changed" });
    await h.answer(await h.start(), true);
    const id = await lastId();
    const ctx = { db, now: () => h.state.now, rng: Math.random };
    expect(await startGateSession(ctx, { guildId: GUILD, userId: USER }, old)).toMatchObject({ kind: "resumed", session: { id, currentIndex: 1 } });
  });

  it("grants neither role once the gate's role has changed after the pass", async () => {
    await h.createGate({ showExplanations: true });
    failGrant();
    const second = await h.answer(await h.start(), true);
    const oldAnswer: string = second.data.components[0].components[0].custom_id;
    const failed = await h.finish(second, true);
    const retry: string = failed.data.components.at(-1).components[0].custom_id;
    expect(retry).toMatch(/^quiz:grant:/);
    expect((await sessions())[0]!.role_id).toBe(ROLE);

    await h.createGate({ roleId: NEW_ROLE });
    h.state.respond = defaultRespond;
    h.state.requests = [];
    for (const id of [retry, oldAnswer, `quiz:review:${await lastId()}:0`]) {
      for (const roles of [[], [ROLE], [NEW_ROLE]]) {
        const result = text(await h.click(id, { roles }));
        expect(result).toContain("can't be used to get a role");
        expect(result).toContain("**Start quiz**");
        expect(result).not.toContain("You have been given");
        expect(result).not.toContain("quiz:grant");
      }
    }
    expect(h.state.requests).toHaveLength(0);

    // 再受験して合格すれば、新しいロールを得られる
    const passed = await h.finish(await h.start(), true);
    expect(text(passed)).toContain(`You have been given <@&${NEW_ROLE}>`);
    expect(h.grants().map((r) => r.url.split("/").at(-1))).toEqual([NEW_ROLE]);
  });

  it("still allows retrying after changes that keep the gate's role", async () => {
    failGrant();
    const failed = await h.finish(await h.start(), true);
    const retry = failed.data.components.at(-1).components[0].custom_id;

    h.advance(1);
    await h.createGate({ title: "Changed", roleId: ROLE });
    h.state.respond = defaultRespond;
    h.state.requests = [];
    expect(text(await h.click(`quiz:review:${await lastId()}:0`))).toContain(retry);
    expect(text(await h.click(retry))).toContain(`You have been given <@&${ROLE}>`);
    expect(h.grants().map((r) => r.url.split("/").at(-1))).toEqual([ROLE]);
  });

  it("grants nothing for an old pass whose role is unknown", async () => {
    await h.finish(await h.start(), true);
    await h.d1.prepare("UPDATE quiz_sessions SET role_id = NULL").run();
    h.state.requests = [];
    const result = text(await h.click(`quiz:grant:${await lastId()}`));
    expect(result).toContain("can't be used to get a role");
    expect(result).not.toContain("quiz:grant");
    expect(h.grants()).toHaveLength(0);
  });

  it("checks the role right before granting and never gives out a dangerous one", async () => {
    let role = Response.json({ permissions: "268435456" });
    h.state.respond = (url) => (url.includes("/members/") ? new Response(null, { status: 204 }) : role.clone());
    // 操作者が管理者でも付与しない
    const blocked = await h.finish(await h.start({ permissions: "8" }), true, { permissions: "8" });
    expect(text(blocked)).toContain("the bot can't give it out");
    const retry = blocked.data.components.at(-1).components[0].custom_id;

    for (const response of [new Response("", { status: 500 }), Response.json({}), new Response("", { status: 404 })]) {
      role = response;
      expect(text(await h.click(retry))).toContain("you don't have the role yet");
    }
    expect(h.grants()).toHaveLength(0);

    role = Response.json({ permissions: "0" });
    expect(text(await h.click(retry))).toContain("You have been given");
    expect(h.grants()).toHaveLength(1);
  });
});

describe("question rendering", () => {
  const choices = (n: number, label = (i: number) => `L${i}`) =>
    Array.from({ length: n }, (_, i) => ({ id: `c${i}`, label: label(i) }));
  const start = async (extra: object) => {
    await h.seed([question("1", "math", { answers: ["c0"], ...extra })]);
    await h.createGate({ rules: rules("builtin:math=1"), shuffleChoices: false });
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
    expect(text(await h.submitQuiz(await h.click(select.custom_id, {}, ["2", "0"])))).toContain("🎉 Passed");
  });

  it("numbers choices whose labels do not fit on a button", async () => {
    const message = await start({ choices: choices(2, (i) => `${i}`.repeat(90)) });
    expect(message.data.components[0].components.map((c: any) => c.label)).toEqual(["1", "2"]);
    expect(message.data.embeds[0].description).toContain("0".repeat(90));
  });
});

describe("admin previews", () => {
  const manager = { permissions: MANAGE_GUILD };
  const practice = async (category: string, count: number, source: "builtin" | "guild" = "builtin") =>
    h.admin(`admin:count:practice:${await categoryKey({ source, category })}`, { values: [String(count)] });
  beforeEach(async () => {
    await h.seed([question("1", "math/algebra"), question("2", "math/geometry")]);
    await h.createGate();
  });

  it("previews a gate despite cooldown and role, without side effects", async () => {
    await h.finish(await h.start(), false);
    const who = { roles: [ROLE], permissions: MANAGE_GUILD };
    for (let i = 0; i < 2; i++) {
      const result = await h.finish(await h.admin(`admin:preview:${await h.gateId()}`, { who }), true, who);
      expect(text(result)).toContain("Preview");
      expect(text(result)).toContain("because 1");
      expect(text(result)).not.toContain("quiz:grant");
    }
    expect(h.grants()).toHaveLength(0);
    // 本番の待機時間はそのまま
    expect(text(await h.start())).toContain("try this quiz again");
  });

  it("does not start a cooldown or occupy the real attempt", async () => {
    await h.finish(await h.admin(`admin:preview:${await h.gateId()}`), false, manager);
    await h.admin(`admin:preview:${await h.gateId()}`);
    expect(text(await h.start())).toContain("Question 1 / 2");
    expect((await sessions()).filter((s) => !s.is_preview)).toHaveLength(1);
  });

  it("previews a category chosen from the menus", async () => {
    const screen = await h.admin("admin:rules:practice:0", { panel: true });
    const category = byId(screen, "admin:category:practice");
    const counts = await h.admin(category.custom_id, { values: [category.options[0].value] });
    expect(components(counts)[0].options.at(-1).value).toBe("2");
    const message = await h.admin(components(counts)[0].custom_id, { values: ["2"] });
    expect(message.data.flags).toBe(EPHEMERAL);
    expect(text(message)).toContain("Question 1 / 2");
    const result = await h.finish(message, true, manager);
    expect(text(result)).toContain("because 2");
    expect(h.grants()).toHaveLength(0);
    expect((await sessions())[0]).toMatchObject({ gate_id: null, is_preview: 1, preview_label: "Math (Built-in)" });

    expect(text(await practice("math", 1))).toContain("Question 1 / 1");
    expect(text(await practice("math", 3))).toContain("not valid");
    expect(text(await practice("math", 1, "guild"))).toContain("not found");
  });

  it("pages through long explanations within Discord's limits", async () => {
    await h.seed(Array.from({ length: 10 }, (_, i) => question(`l${i}`, "long", { explanation: `e${i} `.repeat(300) })), { slug: "long" });
    let message = await h.finish(await practice("long", 10), true, manager);
    let seen = "";
    for (let page = 0; page < 20; page++) {
      for (const embed of message.data.embeds) expect(embed.description.length).toBeLessThanOrEqual(4096);
      seen += text(message);
      const next = message.data.components[0].components[1];
      if (next.disabled) break;
      message = await h.click(next.custom_id, manager);
    }
    for (let i = 0; i < 10; i++) expect(seen).toContain(`prompt l${i}`);
  });
});

describe("error log", () => {
  const LOG = "500000000000000001";
  const STAFF = "600000000000000001";
  const setChannel = (values = [LOG], permissions = "3072") =>
    h.admin("admin:log-channel", {
      values,
      data: { component_type: 8, resolved: { channels: { [LOG]: { id: LOG, permissions } } } },
    });
  const setRole = (values = [STAFF], mentionable = true) =>
    h.admin("admin:alert-role", {
      values,
      data: { component_type: 6, resolved: { roles: { [STAFF]: { id: STAFF, mentionable } } } },
    });
  const logs = () =>
    h.state.requests
      .filter((r) => r.url.endsWith(`/channels/${LOG}/messages`))
      .map((r) => JSON.parse(r.init!.body as string));
  /** ロールの付与だけを失敗させる */
  const failGrant = (status: number, body: object = {}) => {
    h.state.respond = (url) => (url.includes("/members/") ? Response.json(body, { status }) : defaultRespond(url));
  };
  const configure = async () => {
    await setChannel();
    await setRole();
    h.state.requests = [];
  };
  const pass = async (user = USER) => h.finish(await h.start({ user }), true, { user });

  beforeEach(async () => {
    await h.seed([question("1"), question("2")]);
    await h.createGate();
  });

  it("is configured from the admin panel and can be cleared", async () => {
    expect(text(await h.admin("admin:logs", { panel: true }))).toContain("errors are not posted");
    expect(text(await setChannel())).toContain(`<#${LOG}>`);
    expect(logs()).toHaveLength(1);
    const screen = await setRole();
    expect(text(screen)).toContain(`<@&${STAFF}>`);
    expect(text(screen)).toContain(`<#${LOG}>`);
    expect(text(screen)).not.toContain("not mentionable");
    expect(text(await setRole([STAFF], false))).toContain("not mentionable");
    expect(text(await setRole([]))).toContain("nobody is mentioned");
    expect(text(await setChannel([]))).toContain("errors are not posted");
    expect(text(await setRole([GUILD]))).toContain("cannot choose @everyone");
  });

  it("does not save a channel that the manager or the bot cannot post in", async () => {
    expect(text(await setChannel([LOG], "1024"))).toContain("cannot write in");
    h.state.respond = () => Response.json({ code: 50001 }, { status: 403 });
    expect(text(await setChannel())).toContain("Send Messages");
    expect(text(await h.admin("admin:logs"))).toContain("errors are not posted");
  });

  it("posts nothing unless configured, per guild", async () => {
    failGrant(403);
    await pass();
    expect(logs()).toHaveLength(0);
    await h.admin("admin:log-channel", {
      values: [LOG],
      who: { guild: OTHER_GUILD },
      data: { component_type: 8, resolved: { channels: { [LOG]: { id: LOG, permissions: "3072" } } } },
    });
    await pass("200000000000000002");
    expect(logs()).toHaveLength(1); // 設定時の確認メッセージのみ
  });

  it("mentions staff about a failed grant once an hour, but logs every failure", async () => {
    await configure();
    for (const status of [403, 404]) {
      h.state.requests = [];
      await h.d1.prepare("DELETE FROM alert_mentions").run();
      failGrant(status, { code: 1 });
      await pass(`20000000000000${status}1`);
      await pass(`20000000000000${status}2`);
      h.advance(3600);
      await pass(`20000000000000${status}3`);
      const [first, second, third] = logs();
      expect(first.content).toContain(`<@&${STAFF}>`);
      expect(first.allowed_mentions).toEqual({ parse: [], roles: [STAFF] });
      expect(first.embeds[0].description).toContain("Action needed");
      expect(first.embeds[0].description).toContain(`HTTP ${status}`);
      expect(second.content).toBeUndefined();
      expect(second.allowed_mentions.roles).toEqual([]);
      expect(third.content).toContain(`<@&${STAFF}>`);
    }
  });

  it("logs problems that staff cannot fix without a mention", async () => {
    await configure();
    failGrant(500);
    await pass();
    failGrant(404, { message: "Unknown Member", code: 10007 });
    await pass("200000000000000002");
    expect(logs()).toHaveLength(2);
    for (const log of logs()) expect(log.content).toBeUndefined();
  });

  it("mentions staff when a role is too dangerous to give out", async () => {
    await configure();
    h.state.respond = (url) => (url.includes("/roles/") ? Response.json({ permissions: "8" }) : defaultRespond(url));
    await pass();
    expect(logs()).toHaveLength(1);
    expect(logs()[0].content).toContain(`<@&${STAFF}>`);
    expect(logs()[0].embeds[0].description).toContain("never gives out roles");
  });

  it("mentions staff when nobody can start a quiz, but not for previews", async () => {
    await h.createGate({ rules: rules("builtin:math=3") });
    await configure();
    await h.admin(`admin:preview:${await h.gateId()}`);
    expect(logs()).toHaveLength(0);
    expect(text(await h.start())).toContain("be started right now");
    expect(logs()).toHaveLength(1);
    expect(logs()[0].content).toContain(`<@&${STAFF}>`);
  });

  it("mentions again if the alert itself could not be posted", async () => {
    await configure();
    h.state.respond = (url) => new Response(null, { status: isWebhook(url) ? 200 : 403 });
    await pass();
    failGrant(403);
    await pass("200000000000000002");
    expect(logs().map((l) => Boolean(l.content))).toEqual([true, true]);
  });

  it("logs unexpected errors without leaking query parameters", async () => {
    await configure();
    await h.d1.prepare("ALTER TABLE quiz_sessions RENAME TO broken").run();
    try {
      expect(text(await h.start())).toContain("Something went wrong");
    } finally {
      await h.d1.prepare("ALTER TABLE broken RENAME TO quiz_sessions").run();
    }
    expect(logs()).toHaveLength(1);
    const { description } = logs()[0].embeds[0];
    expect(description).toContain("no such table");
    expect(description).not.toContain("params");
    expect(logs()[0].content).toBeUndefined();
  });
});
