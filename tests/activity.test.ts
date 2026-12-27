import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { plain } from "../src/discord/activity-messages";
import { createHarness, defaultRespond, GUILD, MANAGE_GUILD, OTHER_GUILD, question, ROLE, rules, USER, type Harness } from "./helpers";

let h: Harness;
beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h = await createHarness();
});
afterAll(() => h.dispose());

const ERRORS = "500000000000000001";
const RESULTS = "500000000000000002";
const ADMIN = "500000000000000003";
const ADMIN_2 = "500000000000000004";
const PANEL = "400000000000000001";
const ADMINISTRATOR = { permissions: "8" };
const MANAGER = { permissions: MANAGE_GUILD };

beforeEach(async () => {
  await h.reset();
  await h.seed([question("1"), question("2")]);
  await h.createGate();
  await h.d1
    .prepare("INSERT INTO guild_settings (guild_id, log_channel_id, attempt_log_channel_id, admin_log_channel_id, updated_at) VALUES (?, ?, ?, ?, 0)")
    .bind(GUILD, ERRORS, RESULTS, ADMIN)
    .run();
});

const text = (message: any): string => JSON.stringify(message.data);
const posts = (channel: string): any[] =>
  h.state.requests
    .filter((r) => r.method === "POST" && r.url.endsWith(`/channels/${channel}/messages`))
    .map((r) => JSON.parse(r.init!.body as string));
const titles = (channel: string) => posts(channel).map((p) => p.embeds[0].title);
const body = (post: any): string => post.embeds[0].description;
const act = async (action: string, options = {}) => h.admin(`admin:${action}:${await h.gateId()}`, options);
/** ログの投稿先を選ぶ。既定では管理者として操作する */
const choose = (action: string, channel: string | null, who = {}) =>
  h.admin(`admin:${action}`, {
    values: channel ? [channel] : [],
    who: { ...ADMINISTRATOR, ...who },
    data: { component_type: 8, resolved: { channels: channel ? { [channel]: { id: channel, permissions: "3072" } } : {} } },
  });
const settings = (guild = GUILD) => h.d1.prepare("SELECT * FROM guild_settings WHERE guild_id = ?").bind(guild).first<Record<string, any>>();
const failGrants = () => {
  h.state.respond = (url, method) =>
    method === "PUT" ? Response.json({ code: 50013 }, { status: 403 }) : defaultRespond(url);
};
const failPosts = (channel: string) => {
  h.state.respond = (url) =>
    url.includes(`/channels/${channel}/`) ? Response.json({ code: 50001 }, { status: 403 }) : defaultRespond(url);
};

describe("quiz results log", () => {
  it("posts a pass once, together with the role", async () => {
    await h.finish(await h.start(), true);
    expect(titles(RESULTS)).toEqual(["✅ Passed"]);
    const [post] = posts(RESULTS);
    for (const part of ["Gate: **Gate**", `<@${USER}>`, "**2 / 2** (100%)", `<t:${h.state.now.getTime() / 1000}:F>`, `✅ <@&${ROLE}> given`]) {
      expect(body(post)).toContain(part);
    }
    expect(post.content).toBeUndefined();
    expect(post.allowed_mentions).toEqual({ parse: [] });
  });

  it("posts a failed attempt once, ignoring repeated and old answers", async () => {
    const first = await h.start();
    const last = await h.answer(first, true);
    const [check] = await Promise.all([h.answer(last, false), h.answer(last, false), h.answer(last, false)]);
    expect(posts(RESULTS)).toEqual([]);
    await Promise.all([h.submitQuiz(check), h.submitQuiz(check), h.submitQuiz(check)]);
    await h.submitQuiz(check);
    await h.answer(last, true);
    await h.answer(first, true);
    expect(titles(RESULTS)).toEqual(["❌ Not passed"]);
    expect(body(posts(RESULTS)[0])).toContain("**1 / 2** (50%)");
    expect(body(posts(RESULTS)[0])).not.toContain("Role");
  });

  it("posts one pass for repeated submissions", async () => {
    const last = await h.answer(await h.start(), true);
    const [check] = await Promise.all([h.answer(last, true), h.answer(last, true)]);
    expect(posts(RESULTS)).toEqual([]);
    await Promise.all([h.submitQuiz(check), h.submitQuiz(check)]);
    expect(titles(RESULTS)).toEqual(["✅ Passed"]);
  });

  it("posts a failed grant once per pass, then the retry that worked", async () => {
    failGrants();
    const failed = await h.finish(await h.start(), true);
    const retry = failed.data.components.at(-1).components[0].custom_id;
    expect(titles(RESULTS)).toEqual(["✅ Passed"]);
    expect(body(posts(RESULTS)[0])).toContain(`⚠️ <@&${ROLE}> not given`);
    expect(body(posts(RESULTS)[0])).toContain("isn't allowed to give out this role");
    await h.click(retry);
    await h.start();
    expect(titles(RESULTS)).toHaveLength(1);
    expect(posts(ERRORS)).toHaveLength(3);

    h.state.respond = defaultRespond;
    await Promise.all([h.click(retry), h.click(retry), h.start()]);
    await h.click(retry);
    expect(titles(RESULTS)).toEqual(["✅ Passed", "✅ Role given after a retry"]);
    expect(body(posts(RESULTS)[1])).toContain("**2 / 2** (100%)");
  });

  it("posts the first failure of a retry if none was posted for the pass", async () => {
    failGrants();
    await h.d1.prepare("UPDATE guild_settings SET attempt_log_channel_id = NULL").run();
    await h.finish(await h.start(), true);
    await h.d1.prepare("UPDATE guild_settings SET attempt_log_channel_id = ?").bind(RESULTS).run();
    await h.start();
    await h.start();
    expect(titles(RESULTS)).toEqual(["⚠️ Role not given"]);
  });

  it("still posts the pass when granting stops with an unexpected error", async () => {
    const check = await h.answer(await h.answer(await h.start(), true), true);
    await h.d1.exec("CREATE TRIGGER broken BEFORE UPDATE OF grant_claimed_at ON quiz_sessions WHEN NEW.grant_claimed_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'broken'); END");
    try {
      await h.submitQuiz(check);
    } finally {
      await h.d1.exec("DROP TRIGGER broken");
    }
    expect(titles(RESULTS)).toEqual(["✅ Passed"]);
    expect(body(posts(RESULTS)[0])).toContain("not confirmed yet");
  });

  it("leaves out previews and for-fun quizzes", async () => {
    await h.finish(await act("preview"), true, { permissions: MANAGE_GUILD });
    await h.finish(await act("preview"), false, { permissions: MANAGE_GUILD });
    await h.finish(await h.start({ roles: [ROLE] }), true, { roles: [ROLE] });
    await h.finish(await h.start({ roles: [ROLE] }), false, { roles: [ROLE] });
    expect(posts(RESULTS)).toHaveLength(0);
  });

  it("does not affect the attempt when it cannot be posted, and says so in the error log", async () => {
    failPosts(RESULTS);
    expect(text(await h.finish(await h.start(), true))).toContain("You have been given");
    expect(h.grants()).toHaveLength(1);
    expect(titles(ERRORS)).toEqual(["⚠️ Could not post to the quiz results log"]);
  });

  it("never includes questions, choices, answers or the token", async () => {
    await h.createGate({ showExplanations: true });
    await h.finish(await h.start(), false);
    const posted = JSON.stringify(posts(RESULTS));
    for (const secret of ["prompt", "because", "Your answer", "Correct answer", "test-token", "interaction-token"]) {
      expect(posted).not.toContain(secret);
    }
  });
});

describe("admin action log", () => {
  it("records changes to a gate with what changed, who did it and when", async () => {
    await act("cooldown", { values: ["60"] });
    await act("pass", { values: ["80"] });
    await act("pass-count", { values: ["1"] });
    await act("flags", { values: ["showExplanations"] });
    await h.submitGate(`admin:edit:${await h.gateId()}`, { title: "Renamed", description: "new text" });
    expect(new Set(titles(ADMIN))).toEqual(new Set(["Gate changed"]));
    const [cooldown, pass, count, flags, edit] = posts(ADMIN).map(body);
    expect(cooldown).toContain(`By: <@${USER}>`);
    expect(cooldown).toContain(`When: <t:${h.state.now.getTime() / 1000}:F>`);
    expect(cooldown).toContain("Retry cooldown: 10 minutes → 1 minute");
    expect(cooldown).not.toContain("Pass condition");
    expect(pass).toContain("Pass condition: All correct → At least 80% correct");
    expect(count).toContain("Pass condition: At least 80% correct → At least 1 correct answer");
    expect(flags).toContain("Shuffle question order: On → Off");
    expect(flags).toContain("Show answers and explanations at the end: Off → On");
    expect(edit).toContain("Title: Gate → Renamed");
    expect(edit).toContain("Description: changed");
    expect(edit).not.toContain("new text");
  });

  it("records question changes by category and number only", async () => {
    const screen = await act("rules");
    const key = screen.data.components[0].components[0].options[0].value;
    await h.admin(`admin:count:${await h.gateId()}:${key}`, { values: ["1"] });
    expect(body(posts(ADMIN)[0])).toMatch(/Questions from .*: 2 → 1/);
  });

  it("records creating, posting, pausing, resuming and deleting, each once", async () => {
    const id = await h.gateId();
    // 以降は、作成した下書きではなく元のゲートを操作する
    await h.submitGate("admin:new", { title: "Second" });
    const act = (action: string, options = {}) => h.admin(`admin:${action}:${id}`, options);
    const post = () => act("channel", {
      values: [PANEL],
      data: { component_type: 8, resolved: { channels: { [PANEL]: { id: PANEL, permissions: "3072" } } } },
    });
    await Promise.all([post(), post()]);
    await Promise.all([act("pause"), act("pause")]);
    await act("pause");
    await act("resume");
    await act("resume");
    await act("delete");
    await act("confirm-delete");
    expect(titles(ADMIN)).toEqual(["Gate created", "Start panel posted", "Gate paused", "Gate resumed", "Gate deleted"]);
    expect(body(posts(ADMIN)[1])).toContain(`<#${PANEL}>`);
  });

  it("records a cleared cooldown", async () => {
    const member = "200000000000000002";
    await h.finish(await h.start({ user: member }), false, { user: member });
    const id = await h.d1.prepare("SELECT id FROM quiz_sessions").first("id");
    const clear = async () => h.admin(`admin:confirm-clear:${await h.gateId()}:${id}`);
    await clear();
    await clear();
    expect(titles(ADMIN)).toEqual(["Cooldown cleared"]);
    expect(body(posts(ADMIN)[0])).toContain(`Member: <@${member}>`);
    expect(body(posts(ADMIN)[0])).toContain(`By: <@${USER}>`);
  });

  it("records packs that were added, updated and deleted, without their contents", async () => {
    await h.createGate({ rules: rules("guild:own=2") });
    const upload = async (count: number, name: string) => {
      const file = JSON.stringify({ slug: "own", name, questions: Array.from({ length: count }, (_, i) => question(String(i), "own")) });
      h.state.respond = (url) => (url.includes("cdn.discordapp.com") ? new Response(file) : defaultRespond(url));
      await h.submit("admin:import", { file: ["1"] }, { attachments: { 1: { id: "1", filename: "secret-file.json", url: "https://cdn.discordapp.com/secret-file.json" } } });
      const shown = h.state.requests.filter((r) => r.url.includes("/webhooks/")).at(-1)!.init!.body as string;
      return /admin:confirm-pack:[\w-]+/.exec(shown)?.[0];
    };
    await upload(2, "First");
    const confirm = await upload(1, "Second");
    expect(titles(ADMIN)).toEqual(["Quiz pack added"]);
    await h.admin(confirm!);
    await h.admin(confirm!);
    const packId = await h.d1.prepare("SELECT id FROM quiz_packs WHERE guild_id = ?").bind(GUILD).first("id");
    const asked = await h.admin(`admin:delete-pack:${packId}`);
    await h.admin(/admin:confirm-pack:[\w-]+/.exec(text(asked))![0]);
    expect(titles(ADMIN)).toEqual(["Quiz pack added", "Quiz pack updated", "Quiz pack deleted"]);
    expect(body(posts(ADMIN)[1])).toContain("Previous name: First");
    expect(body(posts(ADMIN)[1])).toContain("can't be started because of this:\n• Gate");
    const posted = JSON.stringify(posts(ADMIN));
    for (const secret of ["prompt 0", "because 0", "secret-file", "answers"]) expect(posted).not.toContain(secret);
  });

  it("does not record operations that were refused, failed or changed nothing", async () => {
    await act("pause", { who: { permissions: "0" } });
    await act("cooldown", { values: ["-1"] });
    await act("confirm-delete", { who: { guild: OTHER_GUILD } });
    h.state.respond = (url) => (/\/roles\/\d+$/.test(url) ? Response.json({ permissions: "8" }) : defaultRespond(url));
    await act("cooldown", { values: ["60"] });
    await act("confirm-delete");
    h.state.respond = defaultRespond;
    await act("gate");
    await act("sync");
    await act("preview");
    expect(posts(ADMIN)).toHaveLength(0);
  });

  it("does not affect the operation when it cannot be posted", async () => {
    failPosts(ADMIN);
    expect(text(await act("pause"))).toContain("Paused");
    expect(titles(ERRORS)).toEqual(["⚠️ Could not post to the admin action log"]);
  });

  it("does not let names add lines, mentions or links", async () => {
    await h.submitGate(`admin:edit:${await h.gateId()}`, { title: "a\nBy: <@1> **@everyone** [x](https://example.com)" });
    const line = body(posts(ADMIN)[0]).split("\n").find((l) => l.startsWith("Title:"))!;
    expect(line).toContain("a By\\: \\<\\@1\\> \\*\\*\\@everyone\\*\\* \\[x\\]\\(https\\://");
    expect(posts(ADMIN)[0].allowed_mentions).toEqual({ parse: [] });
    expect(plain("\u202Eabc\r\n  d")).toBe("abc d");
  });
});

describe("log settings", () => {
  it("are off by default, independent, and explain what is posted", async () => {
    await h.d1.exec("DELETE FROM guild_settings");
    const screen = await h.admin("admin:logs", { panel: true });
    for (const part of ["errors are not posted", "results are not posted", "admin actions are not posted", "staff-only"]) {
      expect(text(screen)).toContain(part);
    }
    expect(screen.data.components).toHaveLength(4);
    await h.finish(await h.start(), false);
    await act("pause");
    expect([...posts(RESULTS), ...posts(ADMIN), ...posts(ERRORS)]).toHaveLength(0);

    await choose("attempt-log-channel", RESULTS);
    expect(body(posts(RESULTS)[0])).toContain("staff-only");
    expect(await settings()).toMatchObject({ attempt_log_channel_id: RESULTS, admin_log_channel_id: null, log_channel_id: null });
    await choose("log-channel", ERRORS);
    await choose("admin-log-channel", ADMIN);
    await choose("attempt-log-channel", null);
    expect(await settings()).toMatchObject({ attempt_log_channel_id: null, admin_log_channel_id: ADMIN, log_channel_id: ERRORS });
  });

  it("are not saved when the bot or the manager cannot post in the channel", async () => {
    failPosts(ADMIN_2);
    for (const action of ["log-channel", "attempt-log-channel", "admin-log-channel"]) {
      expect(text(await choose(action, ADMIN_2))).toContain("cannot post in");
      expect(text(await choose(action, ADMIN_2, { permissions: "0" }))).toContain("Manage Server");
    }
    expect(await settings()).toMatchObject({ log_channel_id: ERRORS, attempt_log_channel_id: RESULTS, admin_log_channel_id: ADMIN });
    expect(posts(ADMIN)).toHaveLength(0);
  });

  it("for results and admin actions can only be set, changed or cleared by administrators", async () => {
    // サーバー管理のほかに強い権限があっても、管理者でなければ変えられない
    const strong = { permissions: String(0x7fffffffffffffffn & ~8n) };
    for (const saved of [true, false]) {
      if (!saved) await h.d1.exec("DELETE FROM guild_settings");
      const before = await settings();
      h.state.requests = [];
      for (const who of [MANAGER, strong]) {
        for (const action of ["attempt-log-channel", "admin-log-channel"]) {
          for (const channel of [ADMIN_2, null]) {
            expect(text(await choose(action, channel, who))).toContain("Administrator permission");
          }
        }
      }
      expect(await settings()).toEqual(before);
      expect(h.state.requests.filter((r) => r.url.includes("/channels/"))).toHaveLength(0);
    }
  });

  it("check the permission on every use, also from a screen opened as an administrator", async () => {
    await choose("attempt-log-channel", ADMIN_2);
    h.state.requests = [];
    expect(text(await choose("attempt-log-channel", null, MANAGER))).toContain("Administrator permission");
    expect(await settings()).toMatchObject({ attempt_log_channel_id: ADMIN_2 });
    expect(posts(ADMIN)).toHaveLength(0);
  });

  it("let managers set the error log and alert role only, and show which permission is needed", async () => {
    const disabled = (screen: any) =>
      screen.data.components.flatMap((r: any) => r.components).filter((c: any) => c.disabled).map((c: any) => c.custom_id);
    const restricted = ["admin:attempt-log-channel", "admin:admin-log-channel"];
    const chooseRole = (who: object) =>
      h.admin("admin:alert-role", { values: [ROLE], who, data: { component_type: 6, resolved: { roles: { [ROLE]: { id: ROLE, mentionable: true } } } } });

    for (const screen of [await h.admin("admin:logs", { who: MANAGER }), await choose("log-channel", ADMIN_2, MANAGER), await chooseRole(MANAGER)]) {
      expect(disabled(screen)).toEqual(restricted);
      expect(text(screen)).toContain("need **Administrator**");
      expect(text(screen)).toContain("their menus are turned off");
    }
    expect(await settings()).toMatchObject({
      log_channel_id: ADMIN_2,
      alert_role_id: ROLE,
      attempt_log_channel_id: RESULTS,
      admin_log_channel_id: ADMIN,
    });
    for (const screen of [await h.admin("admin:logs", { who: ADMINISTRATOR }), await choose("log-channel", null), await chooseRole(ADMINISTRATOR)]) {
      expect(disabled(screen)).toEqual([]);
      expect(text(screen)).toContain("need **Administrator**");
      expect(text(screen)).not.toContain("their menus are turned off");
    }
  });

  it("record their own changes, also where the admin log was before", async () => {
    await choose("attempt-log-channel", null);
    expect(body(posts(ADMIN)[0])).toContain(`Quiz results log: <#${RESULTS}> → Off`);
    await choose("admin-log-channel", ADMIN_2);
    expect(titles(ADMIN_2)).toEqual(["Admin action log", "Log settings changed"]);
    expect(body(posts(ADMIN)[1])).toContain(`Admin action log: <#${ADMIN}> → <#${ADMIN_2}>`);
    await choose("admin-log-channel", null);
    expect(body(posts(ADMIN_2)[2])).toContain(`Admin action log: <#${ADMIN_2}> → Off`);
    await act("pause");
    expect(posts(ADMIN_2)).toHaveLength(3);
    expect(posts(ADMIN)).toHaveLength(2);
  });

  it("belong to one server", async () => {
    await choose("admin-log-channel", ADMIN_2, { guild: OTHER_GUILD });
    expect(await settings()).toMatchObject({ admin_log_channel_id: ADMIN });
    h.state.requests = [];
    const id = await h.gateId();
    await h.submitGate("admin:new", { title: "Theirs" }, { guild: OTHER_GUILD });
    await h.admin(`admin:pause:${id}`);
    expect(titles(ADMIN_2)).toEqual(["Gate created"]);
    expect(titles(ADMIN)).toEqual(["Gate paused"]);
  });
});
