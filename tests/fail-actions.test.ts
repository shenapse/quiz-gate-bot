import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { banMember, kickMember } from "../src/discord/rest";
import type { GateChanges } from "../src/services/gates";
import { toFailColumns } from "../src/services/roles";
import { BOT_ROLE, createHarness, defaultRespond, GUILD, question, ROLE, USER, type Harness } from "./helpers";

const [A, B] = ["300000000000000002", "300000000000000003"];
const RESULTS = "500000000000000002";
const ERRORS = "500000000000000001";
const ACTIONS = "500000000000000003";
const ADMIN = { permissions: "8" };
const LIMIT = 300;

let h: Harness;
let guild: Map<string, any>;
/** 付与・キック・BAN の応答を差し替える。undefined なら成功させる */
let onChange: (method: string, url: string) => Response | undefined;

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  h = await createHarness();
});
afterAll(() => h.dispose());

const role = (id: string, extra = {}) => ({ id, position: 1, managed: false, permissions: "0", ...extra });
const error = (status: number, code = 0) => Response.json({ code }, { status, headers: { "Retry-After": "0" } });

beforeEach(async () => {
  await h.reset();
  guild = new Map([ROLE, A, B].map((id) => [id, role(id)]));
  onChange = () => undefined;
  h.state.respond = (url, method) => {
    if (method === "PUT" || method === "DELETE") return onChange(method, url) ?? new Response(null, { status: 204 });
    const one = /\/guilds\/\d+\/roles\/(\d+)$/.exec(url)?.[1];
    if (one) return guild.has(one) ? Response.json(guild.get(one)) : error(404, 10011);
    if (/\/guilds\/\d+\/roles$/.test(url)) {
      return Response.json([role(GUILD, { position: 0 }), ...guild.values(), role(BOT_ROLE, { position: 9, managed: true, permissions: "268435462" })]);
    }
    return defaultRespond(url);
  };
  await h.seed([question("1"), question("2")]);
  await h.createGate({ cooldownSeconds: 0 });
  await h.d1
    .prepare("INSERT INTO guild_settings (guild_id, log_channel_id, attempt_log_channel_id, admin_log_channel_id, updated_at) VALUES (?, ?, ?, ?, 0)")
    .bind(GUILD, ERRORS, RESULTS, ACTIONS)
    .run();
});

const text = (message: any): string => JSON.stringify(message.data);
const set = (failAction: "none" | "role" | "kick" | "ban", failRoleIds: string[] = [], extra: GateChanges = {}) =>
  h.createGate({ failAction, failRoleIds, ...extra });
const saved = async () => {
  const row = await h.d1.prepare("SELECT fail_action, fail_role_ids_json FROM gates").first<Record<string, string>>();
  return [row!.fail_action, JSON.parse(row!.fail_role_ids_json!)];
};
const act = async (action: string, options = {}) => h.admin(`admin:${action}:${await h.gateId()}`, options);
const choose = (value: string, who = {}) => act("fail-action", { values: [value], who });
const chooseRoles = (values: string[], who = {}) => act("fail-roles", { values, who, data: { component_type: 6, resolved: {} } });
const components = (message: any): any[] => (message.data.components ?? []).flatMap((r: any) => r.components);
const idOf = (message: any, label: string): string => components(message).find((c) => c.label === label)?.custom_id;
const quit = async (message: any, who = {}) => h.click(idOf(await h.click(idOf(message, "Give up"), who), "Give up"), who);
const posts = (channel: string): string[] =>
  h.state.requests
    .filter((r) => r.method === "POST" && r.url.endsWith(`/channels/${channel}/messages`))
    .flatMap((r) => JSON.parse(r.init!.body as string).embeds.map((e: any) => e.description));
/** 送信したロールの付与、キック、BAN */
const changes = () =>
  h.state.requests.filter((r) => r.method === "PUT" || r.method === "DELETE").map((r) => `${r.method} ${r.url.split(`/guilds/${GUILD}/`)[1]}`);
const headers = () => h.state.requests.filter((r) => r.method === "PUT" || r.method === "DELETE").map((r) => new Headers(r.init!.headers));
const KICK = `DELETE members/${USER}`;
const BAN = `PUT bans/${USER}`;
const give = (id: string) => `PUT members/${USER}/roles/${id}`;

describe("settings", () => {
  it("normalizes what is stored", () => {
    expect(toFailColumns("role", [B, A, B])).toEqual({ failAction: "role", failRoleIds: [A, B] });
    expect(toFailColumns("role", [])).toEqual({ failAction: "none", failRoleIds: [] });
    expect(toFailColumns("kick", [A])).toEqual({ failAction: "kick", failRoleIds: [] });
  });

  it("opens from the quiz settings, within five rows, and goes back", async () => {
    const settings = await act("conditions");
    expect(settings.data.components).toHaveLength(5);
    const screen = await h.admin(idOf(settings, "On failure: Nothing"));
    expect(components(screen)[0].options.map((o: any) => o.value)).toEqual(["none", "role", "kick", "ban"]);
    expect(components(screen)[1]).toMatchObject({ type: 6, min_values: 0, max_values: 5 });
    expect(idOf(screen, "Back")).toBe(`admin:conditions:${await h.gateId()}`);
  });

  it("choosing roles turns the action on, and clearing them turns it off", async () => {
    expect(text(await choose("role"))).toContain("Now choose the roles");
    expect(await saved()).toEqual(["none", []]);
    const screen = await chooseRoles([B, A]);
    expect(await saved()).toEqual(["role", [A, B]]);
    expect(components(screen)[0].options.find((o: any) => o.default).value).toBe("role");
    expect(components(screen)[1].default_values.map((v: any) => v.id)).toEqual([A, B]);
    expect(text(await act("gate"))).toContain(`On failure: Give <@&${A}>, <@&${B}>`);
    expect(components(await act("conditions")).map((c) => c.label)).toContain("On failure: Give 2 roles");
    await chooseRoles([]);
    expect(await saved()).toEqual(["none", []]);
    expect(posts(ACTIONS).map((p) => p.split("\n").at(-1))).toEqual([
      `On failure: Nothing → Give <@&${A}>, <@&${B}>`,
      `On failure: Give <@&${A}>, <@&${B}> → Nothing`,
    ]);
  });

  it("does not turn off kicking when the role menu is cleared", async () => {
    await set("kick");
    await chooseRoles([], ADMIN);
    expect(await saved()).toEqual(["kick", []]);
  });

  it("rejects roles that can't be given out, even from an administrator", async () => {
    guild.set(B, role(B, { permissions: "2" }));
    expect(text(await chooseRoles([A, B], ADMIN))).toContain("admin or moderation permissions");
    guild.set(B, role(B, { managed: true }));
    expect(text(await chooseRoles([A, B], ADMIN))).toContain("managed by an integration");
    expect(text(await chooseRoles([GUILD], ADMIN))).toContain("@everyone");
    guild.delete(B);
    expect(text(await chooseRoles([A, B], ADMIN))).toContain("no longer exists");
    expect(text(await chooseRoles([ROLE], ADMIN))).toContain("both for passing and for not passing");
    expect(text(await chooseRoles(["1", "2", "3", "4", "5", "6"], ADMIN))).toContain("up to 5");
    expect(text(await choose("explode", ADMIN))).toContain("not valid");
    expect(await saved()).toEqual(["none", []]);
  });

  it("does not let the form make a failure role a role for passing", async () => {
    await set("role", [A]);
    const id = await h.gateId();
    const revision = await h.d1.prepare("SELECT revision FROM gates").first("revision");
    const reply = await h.submit(`admin:edit:${id}:${revision}`, { title: "Gate", description: "", role: [A], remove: [] }, { roles: { [A]: role(A) } }, ADMIN);
    expect(JSON.stringify(h.state.requests.map((r) => r.init?.body)) + text(reply)).toContain("both for passing and for not passing");
    expect(await h.d1.prepare("SELECT role_id FROM gates").first("role_id")).toBe(ROLE);
  });
});

describe("permissions", () => {
  // サーバー管理に加えて、キックとBANの権限を持つ人
  const MODERATOR = { permissions: String(32 | 2 | 4) };

  it.each(["kick", "ban"] as const)("lets only administrators turn %s on or off", async (action) => {
    for (const who of [{}, MODERATOR]) expect(text(await choose(action, who))).toContain("Administrator permission");
    expect(await saved()).toEqual(["none", []]);
    await choose(action, ADMIN);
    expect(await saved()).toEqual([action, []]);
    expect(text(await choose("none", MODERATOR))).toContain("Administrator permission");
    expect(text(await choose(action === "kick" ? "ban" : "kick", MODERATOR))).toContain("Administrator permission");
    expect(text(await chooseRoles([A], MODERATOR))).toContain("Administrator permission");
    expect(await saved()).toEqual([action, []]);
    await choose("none", ADMIN);
    expect(await saved()).toEqual(["none", []]);
  });

  it.each([
    ["kick", "Kick Members", 2],
    ["ban", "Ban Members", 4],
  ] as const)("needs the same permission to manage a gate that can %s", async (action, name, bit) => {
    await set(action);
    const operations: [string, object?][] = [["cooldown", { values: ["60"] }], ["pause"], ["resume"], ["delete"], ["confirm-delete"], ["attempts"], ["preview"], ["keep"]];
    for (const [operation, options] of operations) expect([operation, text(await act(operation, options))]).toEqual([operation, expect.stringContaining(name)]);
    const who = { permissions: String(32 | bit) };
    expect(text(await act("cooldown", { values: ["60"], who }))).toContain("Retry cooldown: 1 minute");
    expect(text(await act("pause", { who }))).toContain("Paused");
    expect(await saved()).toEqual([action, []]);
  });

  it("checks the authority over failure roles like the roles for passing", async () => {
    await set("role", [A]);
    guild.set(A, role(A, { permissions: "131072" }));
    for (const operation of ["pause", "delete", "attempts", "resume"]) expect(text(await act(operation))).toContain("admin permissions that you do not have");
    expect(text(await chooseRoles([]))).toContain("admin permissions that you do not have");
    expect(text(await act("preview"))).toContain("uses these questions");
    // 後から危険な権限が付いたロールは、管理者が外せる
    guild.set(A, role(A, { permissions: "8" }));
    expect(text(await act("cooldown", { values: ["60"], who: ADMIN }))).toContain("admin or moderation permissions");
    await chooseRoles([], ADMIN);
    expect(await saved()).toEqual(["none", []]);
  });
});

describe("warnings for members", () => {
  it("warns before the attempt, before submitting, and before giving up", async () => {
    const panels = async () => {
      const id = await h.gateId();
      const channel = { id: ERRORS, permissions: "3072" };
      await h.admin(`admin:channel:${id}`, { who: ADMIN, values: [ERRORS], data: { component_type: 8, resolved: { channels: { [ERRORS]: channel } } } });
      return posts(ERRORS).at(-1)!;
    };
    expect(await panels()).not.toContain("If you don't pass");
    h.advance(60);
    await set("ban", [], { timeLimitSeconds: LIMIT });
    expect(await panels()).toContain("you will be banned from this server.** This includes giving up and running out of time.");

    const started = await h.start();
    expect(started.data.content).toContain("you will be banned");
    expect(text(await h.click(idOf(started, "Give up")))).toContain("You will be banned from this server");
    expect(text(await h.answer(await h.answer(started, true), true))).toContain("you will be banned");
    await set("kick");
    expect((await h.start()).data.content).toContain("you will be kicked");
    await set("role", [A]);
    expect((await h.start()).data.content).toContain(`You will be given <@&${A}>`);
  });
});

describe("on failure", () => {
  it("does nothing for a pass, or without an action", async () => {
    await h.finish(await h.start(), false);
    expect(changes()).toEqual([]);
    await set("ban");
    await h.finish(await h.start(), true);
    expect(changes()).toEqual([give(ROLE)]);
  });

  it("gives the roles the member lacks, and logs them", async () => {
    await set("role", [A, B]);
    const message = await h.finish(await h.start({ roles: [B] }), false, { roles: [B] });
    expect(message.type).toBe(6);
    expect(changes()).toEqual([give(A)]);
    expect(headers()[0]!.get("X-Audit-Log-Reason")).toBe("Quiz Gate not passed");
    for (const shown of [text(message), posts(RESULTS)[0]!]) {
      expect(shown).toContain(`✅ Given for not passing: <@&${A}>`);
      expect(shown).toContain(`✅ Already had: <@&${B}>`);
    }
    expect(posts(RESULTS)).toHaveLength(1);
  });

  it("reports roles that could not be given, and still gives the others", async () => {
    await set("role", [A, B]);
    guild.set(A, role(A, { permissions: "8" }));
    const message = await h.finish(await h.start(), false);
    expect(changes()).toEqual([give(B)]);
    expect(text(message)).toContain(`⚠️ Not given: <@&${A}>`);
    expect(posts(RESULTS)[0]).toContain("has admin or moderation permissions");
    expect(posts(ERRORS)[0]).toContain("Members who don't pass cannot receive");
    expect(posts(ERRORS)[0]).toContain("**On failure**");
  });

  it.each([
    ["kick", KICK, "Kicked from this server"],
    ["ban", BAN, "Banned from this server"],
  ] as const)("can %s, once, for a submitted or abandoned attempt", async (action, request, shown) => {
    await set(action);
    const check = await h.answer(await h.answer(await h.start(), false), false);
    const replies = await Promise.all([h.submitQuiz(check), h.submitQuiz(check)]);
    await h.submitQuiz(check);
    expect(changes()).toEqual([request]);
    const message = replies.map(text).find((t) => t.includes(shown))!;
    expect(message).not.toContain("try again");
    expect(posts(RESULTS)).toHaveLength(1);
    expect(posts(RESULTS)[0]).toContain(shown);
    expect(decodeURIComponent(headers()[0]!.get("X-Audit-Log-Reason")!)).toBe("Quiz Gate not passed: Gate");
    if (action === "ban") expect(h.state.requests.find((r) => r.method === "PUT")!.init!.body).toBe('{"delete_message_seconds":0}');

    h.advance(1);
    expect(text(await quit(await h.start()))).toContain(shown);
    expect(changes()).toEqual([request, request]);
    expect(posts(RESULTS)).toHaveLength(2);
  });

  it("explains a rejected kick to the member, the results log and staff", async () => {
    await set("kick");
    onChange = () => error(403, 50013);
    const message = await h.finish(await h.start(), false);
    expect(text(message)).toContain("⚠️ Not kicked from this server.");
    expect(text(message)).toContain("press **Start quiz**");
    expect(posts(RESULTS)[0]).toContain("Reason: The bot isn't allowed to kick this member.");
    expect(posts(ERRORS)[0]).toContain("Give the bot Kick Members");
  });

  it("never acts on previews, tries or for-fun quizzes", async () => {
    for (const setting of [["role", [A]], ["kick", []], ["ban", []]] as const) {
      await set(setting[0], [...setting[1]], { timeLimitSeconds: LIMIT });
      const preview = await h.finish(await act("preview", { who: ADMIN }), false, ADMIN);
      expect(text(preview)).toContain("not applied");
      await quit(await act("preview", { who: ADMIN }), ADMIN);
      const fun = { roles: [ROLE] };
      await h.finish(await h.start(fun), false, fun);
      await quit(await h.start(fun), fun);
      const late = [await h.start(fun), await act("preview", { who: ADMIN })] as const;
      h.advance(LIMIT);
      expect(text(await h.answer(late[0], false, fun))).toContain("Time ran out");
      expect(text(await h.answer(late[1], false, ADMIN))).toContain("Time ran out");
    }
    expect(changes()).toEqual([]);
    expect(posts(RESULTS)).toEqual([]);
  });
});

describe("running out of time", () => {
  beforeEach(() => set("kick", [], { timeLimitSeconds: LIMIT }));

  it("acts once when the member's own late answers reveal it", async () => {
    const message = await h.start();
    h.advance(LIMIT);
    const replies = await Promise.all([h.answer(message, true), h.answer(message, true)]);
    await h.answer(message, true);
    await h.scheduled();
    expect(changes()).toEqual([KICK]);
    expect(replies.map(text).join()).toContain("Kicked from this server");
    expect(posts(RESULTS)).toHaveLength(1);
    expect(posts(RESULTS)[0]).toContain("Ran out of time");
    expect(posts(RESULTS)[0]).toContain("Kicked from this server");
  });

  it("acts from the start panel and the give-up screen, without starting a new attempt", async () => {
    await h.start();
    h.advance(LIMIT);
    expect(text(await h.start())).toContain("Kicked from this server");
    expect(await h.d1.prepare("SELECT count(*) AS n FROM quiz_sessions").first("n")).toBe(1);
    expect(changes()).toEqual([KICK]);

    h.advance(1);
    const message = await h.start();
    h.advance(LIMIT);
    expect(text(await h.click(idOf(message, "Give up")))).toContain("Kicked from this server");
    expect(changes()).toEqual([KICK, KICK]);
    expect(posts(RESULTS)).toHaveLength(2);
  });

  it("does not act on someone who never comes back, and says so in the log", async () => {
    const message = await h.start();
    h.advance(LIMIT);
    await h.scheduled();
    await h.answer(message, true);
    await h.start();
    expect(changes()).toEqual([]);
    expect(posts(RESULTS)).toHaveLength(1);
    expect(posts(RESULTS)[0]).toContain("Kick from server was not applied");
  });

  it("does not apply an action chosen after time ran out", async () => {
    await set("none", [], { timeLimitSeconds: LIMIT });
    const message = await h.start();
    h.advance(LIMIT);
    await set("ban", [], { timeLimitSeconds: LIMIT });
    await h.answer(message, true);
    await h.scheduled();
    expect(changes()).toEqual([]);
    expect(posts(RESULTS)[0]).not.toContain("not applied");
  });
});

describe("kicking and banning through Discord", () => {
  const reports: any[] = [];
  const run = (task: typeof kickMember) => {
    reports.length = 0;
    const ctx = {
      env: h.env,
      now: () => h.state.now,
      sleep: async (ms: number) => h.advance(ms / 1000),
      report: (incident: any) => void reports.push(incident),
      fetch: async (url: string, init?: RequestInit) => {
        h.state.requests.push({ url, method: init?.method ?? "GET", init });
        return h.state.respond(url, init?.method ?? "GET");
      },
    };
    return task(ctx, GUILD, USER, "理由");
  };

  it("retries when Discord is busy, and gives up without throwing", async () => {
    let calls = 0;
    onChange = () => (++calls === 1 ? error(429) : undefined);
    expect(await run(kickMember)).toEqual({ status: "done" });
    onChange = () => error(429);
    expect(await run(banMember)).toMatchObject({ status: "failed", reason: expect.stringContaining("busy") });
    expect(reports).toHaveLength(1);
    onChange = () => {
      throw new Error("offline");
    };
    expect(await run(kickMember)).toMatchObject({ status: "failed", reason: expect.stringContaining("could not be reached") });
    expect(reports).toHaveLength(1);
  });

  it("treats a member who already left as nothing to do for a kick", async () => {
    onChange = () => error(404, 10007);
    expect(await run(kickMember)).toEqual({ status: "left" });
    expect(reports).toEqual([]);
    onChange = () => error(404, 10013);
    expect(await run(banMember)).toMatchObject({ status: "failed" });
    expect(reports).toHaveLength(1);
  });

  it("asks staff to act when it is not allowed", async () => {
    onChange = () => error(403, 50013);
    expect(await run(banMember)).toMatchObject({ status: "failed", reason: expect.stringContaining("isn't allowed to ban") });
    expect(reports[0].critical).toMatchObject({ key: "ban", action: expect.stringContaining("server owner") });
  });

  it("confirms a kick or ban whose response was lost", async () => {
    const respond = h.state.respond;
    onChange = () => error(500);
    h.state.respond = (url, method) => (method === "GET" && url.endsWith(`/members/${USER}`) ? error(404, 10007) : respond(url, method));
    expect(await run(kickMember)).toEqual({ status: "done" });
    h.state.respond = (url, method) => (method === "GET" && url.endsWith(`/bans/${USER}`) ? Response.json({}) : respond(url, method));
    expect(await run(banMember)).toEqual({ status: "done" });
    h.state.respond = (url, method) => (method === "GET" ? error(404, 10026) : respond(url, method));
    expect(await run(banMember)).toMatchObject({ status: "failed" });
  });
});
