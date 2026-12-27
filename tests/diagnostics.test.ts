import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { canDraw, checkRules, drawQuestionIds, isShort } from "../src/quiz/sampling";
import { createGate, pauseGate, updateGate, type GateChanges } from "../src/services/gates";
import * as packs from "../src/services/packs";
import * as panelStore from "../src/services/panels";
import { BOT, createHarness, defaultRespond, GUILD, guildRoles, isWebhook, OTHER_GUILD, question, ROLE, rules, type Harness } from "./helpers";

let h: Harness;
beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h = await createHarness();
});
afterAll(() => h.dispose());
beforeEach(async () => {
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  await h.reset();
  await h.seed([question("1"), question("2"), question("3", "math/algebra")]);
});

const CHANNEL = "400000000000000001";
const REQUIRED = "300000000000000005";
const description = (message: any): string => message.data.embeds[0].description;
const ids = (message: any): string[] => message.data.components.flatMap((r: any) => r.components).map((c: any) => c.custom_id);
const options = (message: any): any[] => message.data.components.flatMap((r: any) => r.components).find((c: any) => c.options)?.options ?? [];
/** 一覧のうち、そのゲートの行 */
const line = (message: any, title: string) => description(message).split("\n").find((l) => l.includes(`**${title}**`));

const gate = async (title: string, changes: GateChanges = {}, guild = GUILD) => {
  const created = await createGate(h.db, guild, { title, description: null, roleId: ROLE }, h.state.now);
  return (await updateGate(h.db, created, { rules: rules("builtin:math=2"), ...changes }, h.state.now))!;
};
let nextPanel = 0;
const addPanel = (gateId: string, values: { hash?: string; claimed?: number; attempted?: number; guild?: string; channel?: string } = {}) =>
  h.d1
    .prepare("INSERT INTO panels (message_id, channel_id, guild_id, gate_id, rendered_hash, claimed_at, attempted_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(`9${nextPanel++}`, values.channel ?? CHANNEL, values.guild ?? GUILD, gateId, values.hash ?? null, values.claimed ?? null, values.attempted ?? null)
    .run();
const post = (id: string) =>
  h.admin(`admin:channel:${id}`, {
    values: [CHANNEL],
    data: { component_type: 8, resolved: { channels: { [CHANNEL]: { id: CHANNEL, permissions: "3072" } } } },
  });
const overview = (page = 0, options = {}) => h.admin(`admin:diagnostics:${page}`, options);
const detail = (id: string, options = {}) => h.admin(`admin:diagnose:${id}:0`, options);
const withRoles = (roles: object[]) => {
  h.state.respond = (url) => (url.endsWith("/roles") ? Response.json(roles) : defaultRespond(url));
};
const failing = (match: (url: string) => boolean) => {
  h.state.respond = (url) => (match(url) ? new Response("", { status: 403 }) : defaultRespond(url));
};

describe("question availability", () => {
  const counts = [
    { source: "builtin" as const, category: "math", questionCount: 2 },
    { source: "builtin" as const, category: "math/algebra", questionCount: 3 },
    { source: "guild" as const, category: "math", questionCount: 9 },
  ];
  const candidates = counts.flatMap(({ questionCount, ...c }) =>
    Array.from({ length: questionCount }, (_, i) => ({ ...c, id: `${c.source}:${c.category}:${i}` })),
  );

  it("counts what is left for a category after its subcategories, and agrees with the real draw", () => {
    const checks = checkRules(counts, rules("builtin:math=3,builtin:math/algebra=3"));
    expect(checks.map(({ rule, matching, available }) => [rule.category, matching, available])).toEqual([
      ["math/algebra", 3, 3],
      ["math", 5, 2],
    ]);
    for (let parent = 1; parent <= 6; parent++) {
      for (let child = 1; child <= 4; child++) {
        const set = rules(`builtin:math=${parent},builtin:math/algebra=${child}`);
        const possible = child <= 3 && parent + child <= 5;
        expect(checkRules(counts, set).some(isShort)).toBe(!possible);
        expect(canDraw(candidates, set)).toBe(possible);
        if (possible) expect(new Set(drawQuestionIds(candidates, set)).size).toBe(parent + child);
        else expect(() => drawQuestionIds(candidates, set)).toThrow("Not enough questions");
      }
    }
  });
});

describe("gate diagnostics", () => {
  it("opens privately from the admin panel, the gate list used by old panels, and a gate", async () => {
    const { id } = await gate("Gate");
    expect(ids(await h.setup())).toContain("admin:diagnostics:0");
    expect(ids(await h.admin("admin:gates:0", { panel: true }))).toContain("admin:diagnostics:0");
    expect(ids(await h.admin(`admin:gate:${id}`))).toContain(`admin:diagnose:${id}:0`);
    const reply = await overview(0, { panel: true });
    expect(reply).toMatchObject({ type: 5, data: { flags: 64 } });
    expect((await overview()).type).toBe(6);
    for (const denied of [await overview(0, { who: { permissions: "0" } }), await detail(id, { who: { permissions: "0" } })]) {
      expect(JSON.stringify(denied)).toContain("Manage Server");
    }
  });

  it("lists problem gates first and tells drafts and paused gates apart", async () => {
    const ready = await gate("Ready");
    await post(ready.id);
    await gate("Draft", { rules: [] });
    await pauseGate(h.db, await gate("Paused"), h.state.now);
    await gate("Unposted");
    await gate("Short", { rules: rules("builtin:math=4") });
    const message = await overview();
    expect(line(message, "Ready")).toBe("✅ **Ready**");
    expect(line(message, "Draft")).toBe("📝 **Draft** (Draft)");
    expect(line(message, "Paused")).toBe("⏸ **Paused** (Paused)");
    expect(line(message, "Unposted")).toBe("⚠️ **Unposted** — No start panel on record");
    expect(line(message, "Short")).toContain("❌ **Short** — Not enough questions");
    expect(options(message).map((o) => o.label)).toEqual(["Short", "Unposted", "Draft", "Paused", "Ready"]);
    expect(description(message)).toContain("**5 gates:** ❌ 1 with problems • ⚠️ 1 to review • 📝 1 draft • ⏸ 1 paused • ✅ 1 ready");
    expect(description(await detail(ready.id))).toContain("✅ No problems found.");
  });

  it("explains every role problem and how to fix it, and clears once fixed", async () => {
    const { id } = await gate("Gate", { requiredRoleId: REQUIRED });
    withRoles(guildRoles({ target: { position: 5, permissions: "8" }, bot: { permissions: "0" } }));
    const problems = description(await detail(id));
    for (const part of ["admin or moderation permissions", "drag the bot's role above", "turn on **Manage Roles**", "Choose another required role"]) {
      expect(problems).toContain(part);
    }
    expect(description(await overview()).split("\n").slice(0, 3).join()).toContain("doesn't have the Manage Roles");
    withRoles(guildRoles().filter((r) => r.id !== ROLE));
    expect(description(await detail(id))).toContain("The role to give out no longer exists");
    withRoles([...guildRoles(), { id: REQUIRED, position: 1, managed: false, permissions: "0" }]);
    expect(description(await detail(id))).not.toContain("❌");
  });

  it("reports a failure role that can't be given out", async () => {
    const FAIL = "300000000000000006";
    const { id } = await gate("Gate", { failAction: "role", failRoleIds: [FAIL] });
    const failRole = (extra = {}) => ({ id: FAIL, position: 1, managed: false, permissions: "0", ...extra });
    const found = async (...roles: object[]) => {
      withRoles([...guildRoles(), ...roles]);
      return description(await detail(id));
    };
    expect(await found()).toContain(`❌ Some roles to give to members who don't pass no longer exist: \`${FAIL}\``);
    expect(await found(failRole({ managed: true }))).toContain("can't be given to members who don't pass");
    expect(await found(failRole({ permissions: "8" }))).toContain("so the bot won't give it to members who don't pass");
    expect(await found(failRole({ position: 5 }))).toContain(`highest role is not above <@&${FAIL}>`);
    const fine = await found(failRole());
    expect(fine).not.toContain("❌");
    expect(fine).toContain(`On failure: Give <@&${FAIL}>`);
    withRoles(guildRoles());
    expect(line(await overview(), "Gate")).toContain("Role to give on failure was deleted");
  });

  it.each([
    ["kick", "Kick Members", 2n],
    ["ban", "Ban Members", 4n],
  ] as const)("requires the bot's permission to %s, when diagnosing and when posting", async (failAction, name, bit) => {
    const { id } = await gate("Gate", { failAction });
    const who = { permissions: "8" };
    const send = () =>
      h.admin(`admin:channel:${id}`, { who, values: [CHANNEL], data: { component_type: 8, resolved: { channels: { [CHANNEL]: { id: CHANNEL, permissions: "3072" } } } } });
    const posted = () => h.state.requests.filter((r) => r.url.endsWith(`/channels/${CHANNEL}/messages`)).length;
    expect(description(await detail(id))).toContain(`❌ The bot doesn't have the ${name} permission`);
    expect(line(await overview(), "Gate")).toContain(`Bot lacks ${name}`);
    expect(JSON.stringify(await send())).toContain(`The start panel was not posted`);
    expect(posted()).toBe(0);

    for (const permissions of [String(268435456n | bit), "8"]) {
      withRoles(guildRoles({ bot: { permissions } }));
      expect(description(await detail(id))).not.toContain("❌");
    }
    await send();
    expect(posted()).toBe(1);

    // Bot のロールを読み取れなければ、問題とは決めつけない
    failing((url) => url.endsWith(`/members/${BOT}`));
    const unknown = description(await detail(id));
    expect(unknown).toContain("❓");
    expect(unknown).not.toContain(name);
  });

  it("shows needed and available questions per category, including overlaps, disabled questions and other packs", async () => {
    await h.seed([question("g1", "history"), question("g2", "history", { enabled: false })], { slug: "own", guildId: GUILD });
    await h.seed([question("o1", "history"), question("o2", "history")], { slug: "other", guildId: OTHER_GUILD });
    const { id } = await gate("Gate", { rules: rules("builtin:math=3,builtin:math/algebra=1,guild:history=2") });
    const message = description(await detail(id));
    expect(message).toContain("❌ Math (Built-in): needs 3, 2 available (3 in total, 1 used by its subcategories in this gate) — **1 short**");
    expect(message).toContain("✅ Math › Algebra (Built-in): needs 1, 1 available");
    expect(message).toContain("❌ History (This server): needs 2, 1 available — **1 short**");
    expect(message).toContain("**Upload quiz pack**");
    // 組み込みのカテゴリには問題を追加できない
    const builtin = await gate("Built-in", { rules: rules("builtin:math=9") });
    expect(description(await detail(builtin.id))).not.toContain("Upload quiz pack");
    expect(message).not.toMatch(/prompt|because/);
  });

  it("reports a pass condition that needs more correct answers than there are questions", async () => {
    const { id } = await gate("Gate", { passType: "count", passThreshold: 3 });
    const message = await detail(id);
    expect(description(message)).toContain("❌ Nobody can pass: 3 correct answers needed, but the quiz has only 2 questions.\n→ Lower the number under **Quiz settings**");
    expect(line(await overview(), "Gate")).toContain("❌ **Gate** — Pass condition can't be met");
    await gate("Reachable", { passType: "count", passThreshold: 2 });
    await gate("Draft", { rules: [], passType: "count", passThreshold: 3 });
    const all = await overview();
    expect(line(all, "Reachable")).not.toContain("❌");
    expect(line(all, "Draft")).toBe("📝 **Draft** (Draft)");

    // 問題数を読み取れなくても、設定だけで判定できる
    vi.spyOn(packs, "countQuestions").mockRejectedValue(new Error("D1"));
    expect(description(await detail(id))).toContain("Nobody can pass");
  });

  it("tells apart start panels that are current, waiting, updating or failed", async () => {
    const { id } = await gate("Gate");
    await post(id);
    expect(description(await detail(id))).toContain("Start panels: 1 on record (all up to date)");
    const now = h.state.now.getTime();
    await addPanel(id, { hash: "old" });
    await addPanel(id, { claimed: now - 90_000, attempted: now - 90_000 });
    await addPanel(id, { claimed: now - 1000, attempted: now - 1000 });
    await addPanel(id, { attempted: now - 1000, channel: "400000000000000002" });
    const message = description(await detail(id));
    expect(message).toContain("5 on record (1 failed to update, 2 waiting for an update, 1 being updated)");
    expect(message).toContain("failed in <#400000000000000002>");
    expect(message).toContain("**Update start panels**");
    expect(line(await overview(), "Gate")).toContain("⚠️");
  });

  it("reports panels of drafts and of deleted gates", async () => {
    const { id } = await gate("Emptied", { rules: [] });
    await addPanel(id);
    await addPanel("deleted-gate");
    await addPanel("foreign-gate", { guild: OTHER_GUILD });
    const message = await overview();
    expect(line(message, "Emptied")).toContain("❌ **Emptied** (Draft) — Start panel posted without questions");
    expect(description(message)).toContain("1 start panel of deleted gates");
  });

  it("marks only what could not be read as unknown", async () => {
    const { id } = await gate("Gate", { rules: rules("builtin:math=4"), requiredRoleId: REQUIRED });
    failing((url) => url.endsWith(`/members/${BOT}`));
    let message = description(await detail(id));
    expect(message).toContain("❓ The bot's own roles could not be read");
    expect(message).toContain("Choose another required role");
    expect(message).toContain("There are not enough questions");
    expect(message).not.toContain("turn on **Manage Roles**");
    expect(message).not.toContain("highest role");

    failing((url) => url.endsWith("/roles"));
    message = description(await detail(id));
    expect(message).toContain("❓ The server's roles could not be read");
    expect(message).toContain("**1 short**");
    expect(message).not.toContain("no longer exists");
    expect(line(await overview(), "Gate")).toContain("Not enough questions; Roles unknown");

    h.state.respond = async (url) => {
      if (!isWebhook(url)) throw new TypeError("network down");
      return defaultRespond(url);
    };
    expect(description(await detail(id))).toContain("❓ The server's roles could not be read");

    h.state.respond = defaultRespond;
    vi.spyOn(packs, "countQuestions").mockRejectedValue(new Error("D1"));
    vi.spyOn(panelStore, "groupPanels").mockRejectedValue(new Error("D1"));
    message = description(await detail(id));
    expect(message).toContain("❓ The number of available questions could not be read");
    expect(message).toContain("❓ The start panel records could not be read");
    expect(message).toContain("Choose another required role");
    expect(message).not.toContain("No start panel");
  });

  it("only reads, even when a check fails and an error log is set", async () => {
    const { id } = await gate("Gate");
    await addPanel(id, { hash: "old" });
    await h.d1.prepare("INSERT INTO guild_settings (guild_id, log_channel_id, updated_at) VALUES (?, ?, 0)").bind(GUILD, CHANNEL).run();
    const dump = async () =>
      Promise.all(["gates", "panels", "panel_posts", "quiz_sessions", "alert_mentions"].map(async (t) => (await h.d1.prepare(`SELECT * FROM ${t}`).all()).results));
    const before = await dump();
    failing((url) => url.endsWith(`/members/${BOT}`));
    await overview();
    await detail(id);
    expect(await dump()).toEqual(before);
    expect(h.state.requests.filter((r) => !isWebhook(r.url) && r.method !== "GET")).toEqual([]);
  });

  it("keeps the calls constant and the screens within Discord's limits for many gates", async () => {
    const long = `category-${"x".repeat(80)}`;
    const heavy = rules(Array.from({ length: 20 }, (_, i) => `guild:${long}/${i}${"y".repeat(80)}=2`).join(","));
    withRoles(guildRoles({ target: { position: 5, permissions: "8" }, bot: { permissions: "0" } }));
    let last!: Awaited<ReturnType<typeof gate>>;
    for (let i = 0; i < 23; i++) last = await gate(`${"*".repeat(95)}${i}`, { rules: heavy, requiredRoleId: REQUIRED });
    const batchedReads = vi.spyOn(packs, "countQuestions");
    h.state.requests = [];
    const message = await overview(2);
    expect(h.state.requests.filter((r) => !isWebhook(r.url))).toHaveLength(3);
    expect(batchedReads).toHaveBeenCalledTimes(1);
    expect(options(message)).toHaveLength(3);
    expect(ids(message)).toEqual(expect.arrayContaining(["admin:open-diagnosis:2", "admin:diagnostics:1", "admin:diagnostics:2"]));
    const full = await overview(0);
    expect(options(full)).toHaveLength(10);
    expect(description(full)).toContain("Select a gate to see the details");
    // 範囲外のページは最後のページにする
    expect(options(await overview(99))).toHaveLength(3);

    const opened = await h.admin("admin:open-diagnosis:2", { values: [last.id] });
    expect(ids(opened)).toEqual([`admin:diagnose:${last.id}:2`, `admin:gate:${last.id}`, "admin:diagnostics:2"]);
    for (const screen of [message, full, opened]) {
      expect(description(screen).length).toBeLessThanOrEqual(4096);
      for (const id of ids(screen)) expect(id.length).toBeLessThanOrEqual(100);
      for (const option of options(screen)) expect(option.description.length).toBeLessThanOrEqual(100);
    }
  });

  it("keeps servers separate", async () => {
    const other = await gate("Elsewhere", {}, OTHER_GUILD);
    const message = await overview();
    expect(description(message)).toContain("There are no gates yet");
    expect(description(message)).not.toContain("Elsewhere");
    for (const denied of [await detail(other.id), await h.admin("admin:open-diagnosis:0", { values: [other.id] })]) {
      expect(JSON.stringify(denied)).toContain("Gate not found");
    }
  });
});
