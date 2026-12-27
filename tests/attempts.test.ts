import { drizzle } from "drizzle-orm/d1";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../src/db/schema";
import { deleteGate, updateGate } from "../src/services/gates";
import { getGateStats, getMemberAttempts, waiveCooldown } from "../src/services/attempts";
import { createHarness, defaultRespond, GUILD, MANAGE_GUILD, OTHER_GUILD, question, ROLE, rules, USER, type Harness } from "./helpers";

let h: Harness;
beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h = await createHarness();
});
afterAll(() => h.dispose());
beforeEach(async () => {
  await h.reset();
  await h.seed([question("1"), question("2"), question("3"), question("4")]);
  await h.createGate({ cooldownSeconds: 600 });
});

const OTHER_USER = "200000000000000002";
const text = (message: any): string => JSON.stringify(message.data);
const buttons = (message: any): any[] => message.data.components.flatMap((r: any) => r.components);
const idOf = (message: any, label: string): string => buttons(message).find((b) => b.label === label)?.custom_id;

const stats = async (who = {}) => h.admin(`admin:attempts:${await h.gateId()}`, { who });
const member = async (user = USER, page = 0, who = {}) => h.admin(`admin:member:${await h.gateId()}:${user}:${page}`, { who });
const take = async (correct: boolean, user = USER) => h.finish(await h.start({ user }), correct, { user });
const askClear = async (user = USER) => h.admin(idOf(await member(user), "Clear cooldown"));
const waived = async () => h.d1.prepare("SELECT count(*) AS n FROM quiz_sessions WHERE cooldown_waived_at IS NOT NULL").first("n");
const canStart = async (user = USER) => !text(await h.start({ user })).includes("You can try this quiz again");

interface Row {
  id: string;
  user?: string;
  guild?: string;
  gate?: string | null;
  status?: string;
  score?: number;
  total?: number;
  preview?: number;
  finishedAt?: number;
  role?: string | null;
  grant?: string | null;
}
const insert = async (rows: Row[]) => {
  const gateId = await h.gateId();
  const now = h.state.now.getTime();
  await h.d1.batch(
    rows.map(({ id, user = USER, guild = GUILD, gate = gateId, status = "failed", score = 0, total = 2, preview = 0, finishedAt = now, role = null, grant = null }) =>
      h.d1
        .prepare(
          `INSERT INTO quiz_sessions (id, guild_id, user_id, gate_id, status, score, total, is_preview, started_at, finished_at, role_id, grant_status, gate_revision, questions_snapshot_json, answers_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'not json: must not be read', '[]')`,
        )
        .bind(id, guild, user, gate, status, score, total, preview, finishedAt, finishedAt, role, grant),
    ),
  );
};
const secondGate = async (guild = GUILD) => {
  await h.d1
    .prepare("INSERT INTO gates (id, guild_id, slug, title, role_id, rules_json, created_at, updated_at) VALUES ('other-gate', ?, 'other', 'Other', ?, '[]', 0, 0)")
    .bind(guild, ROLE)
    .run();
  return "other-gate";
};

describe("gate statistics", () => {
  it("is reachable from the gate and handles a gate without attempts", async () => {
    const gate = await h.admin(`admin:gate:${await h.gateId()}`);
    const screen = await h.admin(idOf(gate, "Attempts"));
    expect(text(screen)).toContain("Nobody has finished this quiz in the last 90 days");
    expect(text(screen)).not.toContain("NaN");
  });

  it("weighs attempts equally whatever their number of questions, and names the period and denominators", async () => {
    const day = 86_400_000;
    const now = h.state.now.getTime();
    await insert([
      { id: "a", score: 1, total: 2, finishedAt: now - 2 * day },
      { id: "b", score: 10, total: 10, status: "passed", finishedAt: now - day },
      { id: "c", user: OTHER_USER, score: 0, total: 5, finishedAt: now },
    ]);
    const shown = text(await stats());
    expect(shown).toContain("Members: **2**");
    expect(shown).toContain("Attempts: **3**");
    expect(shown).toContain("Pass rate (attempts): **33.3%** (1 of 3 attempts)");
    expect(shown).toContain("Pass rate (members): **50%** (1 of 2 members)");
    expect(shown).toContain("Average score: **50%** correct (over 3 attempts)");
    expect(shown).toContain("Average attempts per member: **1.5**");
    expect(shown).toContain("Period: last 90 days");
    expect(shown).toContain(`<t:${(now - 2 * day) / 1000}:f> to <t:${now / 1000}:f>`);
  });

  it("leaves out unfinished attempts, previews, for-fun quizzes, other gates and other servers", async () => {
    const other = await secondGate();
    await insert([
      { id: "counted", score: 1 },
      { id: "active", status: "in_progress" },
      { id: "preview", preview: 1, status: "passed", score: 2 },
      { id: "other-gate-attempt", gate: other },
      { id: "other-guild", guild: OTHER_GUILD },
    ]);
    const gate = (await h.db.query.gates.findFirst({ where: (g, { ne }) => ne(g.id, other) }))!;
    expect(await getGateStats(h.db, gate, h.state.now)).toMatchObject({ members: 1, attempts: 1, passes: 0, passedMembers: 0, averageScore: 50 });
    expect((await getMemberAttempts(h.db, gate, USER, 0, h.state.now)).history.map((a) => a.id)).toEqual(["counted"]);
  });

  it("leaves out for-fun quizzes actually taken by a member who has the role", async () => {
    const who = { roles: [ROLE] };
    await h.finish(await h.start(who), true, who);
    expect(text(await stats())).toContain("Nobody has finished");
    expect(text(await member())).toContain("No finished attempts");
  });

  it("is computed from an index, without reading questions and answers", async () => {
    const queries: { query: string; params: unknown[] }[] = [];
    const db = drizzle(h.d1, { schema, logger: { logQuery: (query, params) => void queries.push({ query, params }) } });
    await getGateStats(db, { guildId: GUILD, id: "g" }, h.state.now);
    expect(queries).toHaveLength(1);
    const plan = await h.d1.prepare(`EXPLAIN QUERY PLAN ${queries[0]!.query}`).bind(...queries[0]!.params).all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join()).toContain("COVERING INDEX quiz_sessions_stats_idx");
  });
});

describe("member attempts", () => {
  it("shows a chosen member's results without questions or answers", async () => {
    await take(false);
    h.advance(601);
    await take(true);
    const shown = await h.admin(`admin:choose-member:${await h.gateId()}`, { values: [USER], data: { component_type: 5, resolved: { users: {} } } });
    expect(text(shown)).toContain("Finished attempts (last 90 days): 2 (1 passed, best score 100%)");
    expect(text(shown)).toContain("**#1** ❌ Not passed • 0 / 2 (0%)");
    expect(text(shown)).toContain(`**#2** ✅ Passed • 2 / 2 (100%) • <t:${h.state.now.getTime() / 1000}:f> • <@&${ROLE}> given`);
    expect(text(shown)).not.toMatch(/prompt \d|because \d/);
    expect(text(await member(OTHER_USER))).toContain("No finished attempts");
  });

  it("rejects a selection that is not a member menu", async () => {
    expect(text(await h.admin(`admin:choose-member:${await h.gateId()}`, { values: [USER] }))).toContain("no longer supported");
  });

  it("shows progress and the cooldown deadline", async () => {
    await h.answer(await h.start(), true);
    expect(text(await member())).toContain("In progress: 1 of 2 questions answered");
    h.advance(86_400);
    expect(text(await member())).toContain("In progress: None");
    await take(false);
    expect(text(await member())).toContain(`⏳ until <t:${h.state.now.getTime() / 1000 + 600}:f>`);
    h.advance(600);
    const ended = await member();
    expect(text(ended)).toContain("Not waiting");
    expect(idOf(ended, "Clear cooldown")).toBeUndefined();
  });

  it("tells apart the ways a role can be undelivered", async () => {
    await insert([
      { id: "a", status: "passed", role: ROLE, grant: "pending" },
      { id: "b", status: "passed", role: "300000000000000007", grant: "pending" },
      { id: "c", status: "passed", role: ROLE },
    ]);
    const shown = text(await member());
    expect(shown).toContain(`<@&${ROLE}> not given yet`);
    expect(shown).toContain("the gate's role has changed since");
    expect(shown).toContain("not recorded");
  });

  it("goes through the history in pages, newest first, and clamps the page", async () => {
    const now = h.state.now.getTime();
    await insert(Array.from({ length: 23 }, (_, i) => ({ id: `s${i}`, finishedAt: now + i * 1000 })));
    const first = await member();
    expect(text(first)).toContain("**#23**");
    expect(text(first)).not.toContain("**#13**");
    const second = await h.admin(idOf(first, "Next (1/3)"));
    expect(text(second)).toContain("**#13**");
    expect(text(second)).toContain("**#4**");
    const last = await member(USER, 99);
    expect(text(last)).toContain("**#1**");
    expect(text(last)).not.toContain("**#4**");
    expect(text(await member(USER, NaN))).toContain("**#23**");
  });
});

describe("clearing a cooldown", () => {
  it("asks first, then lets only that member start again and keeps the records", async () => {
    await take(false);
    await take(false, OTHER_USER);
    const confirm = await askClear();
    expect(text(confirm)).toContain("Clear this cooldown?");
    expect(await waived()).toBe(0);
    expect(await canStart()).toBe(false);

    const done = await h.admin(idOf(confirm, "Clear cooldown"));
    expect(text(done)).toContain("✅ Cooldown cleared");
    expect(text(done)).toContain("cooldown cleared <t:");
    expect(text(done)).toContain("Not waiting");
    expect(text(await stats())).toContain("Attempts: **2**");
    expect(await canStart()).toBe(true);
    expect(await canStart(OTHER_USER)).toBe(false);
  });

  it("does not bring back an older cooldown, and applies the usual one to the next failure", async () => {
    await take(false);
    h.advance(601);
    await take(false);
    await h.admin(idOf(await askClear(), "Clear cooldown"));
    await h.createGate({ cooldownSeconds: 604_800 });
    expect(text(await member())).toContain("Not waiting");
    h.advance(1);
    await take(false);
    expect(await canStart()).toBe(false);
    expect(text(await member())).toContain("⏳ until");
  });

  it("tells the member that they can try again when they reopen the result", async () => {
    await take(false);
    await h.admin(idOf(await askClear(), "Clear cooldown"));
    const id = await h.d1.prepare("SELECT id FROM quiz_sessions").first("id");
    expect(text(await h.click(`quiz:review:${id}:0`))).toContain("To try again, press");
  });

  it("does not clear a newer cooldown from an old screen", async () => {
    await take(false);
    const old = await member();
    const confirm = await h.admin(idOf(old, "Clear cooldown"));
    h.advance(601);
    await take(false);
    for (const id of [idOf(old, "Clear cooldown"), idOf(confirm, "Clear cooldown")]) {
      const reply = await h.admin(id);
      expect(text(reply)).toContain("Nothing was cleared");
      expect(text(reply)).toContain("⏳ until");
    }
    expect(await waived()).toBe(0);
    expect(await canStart()).toBe(false);
  });

  it("does nothing when the cooldown already ended", async () => {
    await take(false);
    const confirm = await askClear();
    h.advance(600);
    expect(text(await h.admin(idOf(confirm, "Clear cooldown")))).toContain("Nothing was cleared");
    expect(await waived()).toBe(0);
  });

  it("clears once when confirmed several times at once", async () => {
    await take(false);
    const gate = (await h.db.query.gates.findFirst())!;
    const sessionId = (await h.d1.prepare("SELECT id FROM quiz_sessions").first<string>("id"))!;
    const clear = () => waiveCooldown(h.db, gate, { userId: USER, sessionId }, h.state.now);
    const results = await Promise.all([clear(), clear(), clear()]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("rechecks the gate when it changes while the admin's authority is being checked", async () => {
    await take(false);
    const confirm = await askClear();
    const change = async (act: () => Promise<unknown>) => {
      h.state.respond = async (url) => {
        if (/\/roles\/\d+$/.test(url)) await act();
        return defaultRespond(url);
      };
      const reply = text(await h.admin(idOf(confirm, "Clear cooldown")));
      h.state.respond = defaultRespond;
      return reply;
    };
    const gate = async () => (await h.db.query.gates.findFirst())!;
    expect(await change(async () => updateGate(h.db, await gate(), { roleId: "300000000000000007" }, h.state.now))).toContain(
      "changed or deleted by someone else",
    );
    expect(await waived()).toBe(0);
    expect(await change(async () => deleteGate(h.db, await gate()))).toContain("Attempt not found");
  });

  it("refuses attempts of another gate and previews", async () => {
    const other = await secondGate();
    await insert([
      { id: "elsewhere", gate: other },
      { id: "preview", preview: 1 },
    ]);
    const gateId = await h.d1.prepare("SELECT id FROM gates WHERE id <> 'other-gate'").first("id");
    for (const id of ["elsewhere", "preview", "missing"]) {
      expect(text(await h.admin(`admin:clear:${gateId}:${id}`))).toContain("Attempt not found");
      expect(text(await h.admin(`admin:confirm-clear:${gateId}:${id}`))).toContain("Attempt not found");
    }
    expect(await waived()).toBe(0);
  });
});

describe("permissions", () => {
  const actions = async () => {
    const gateId = await h.gateId();
    const id = await h.d1.prepare("SELECT id FROM quiz_sessions").first("id");
    return [`attempts:${gateId}`, `member:${gateId}:${USER}:0`, `clear:${gateId}:${id}`, `confirm-clear:${gateId}:${id}`].map((a) => `admin:${a}`);
  };

  it("checks the server and Manage Server on every action", async () => {
    await take(false);
    for (const id of await actions()) {
      expect(text(await h.admin(id, { who: { guild: OTHER_GUILD } }))).toContain("Gate not found");
      expect(text(await h.admin(id, { who: { permissions: "0" } }))).toContain("Manage Server");
    }
    expect(await waived()).toBe(0);
  });

  it("requires the strong permissions of the gate's role on every action", async () => {
    await take(false);
    const manageRoles = String(1 << 28);
    h.state.respond = (url) =>
      /\/roles\/\d+$/.test(url) ? Response.json({ id: ROLE, managed: false, permissions: manageRoles }) : defaultRespond(url);
    const choose = { values: [USER], data: { component_type: 5, resolved: { users: {} } } };
    expect(text(await h.admin(`admin:choose-member:${await h.gateId()}`, choose))).toContain("You cannot manage this gate");
    for (const id of await actions()) expect(text(await h.admin(id))).toContain("You cannot manage this gate");
    expect(await waived()).toBe(0);
    const strong = { permissions: String(Number(MANAGE_GUILD) + Number(manageRoles)) };
    expect(text(await stats(strong))).toContain("Attempts: **1**");
  });

  it("does nothing when the role cannot be checked", async () => {
    await take(false);
    h.state.respond = (url) => (/\/roles\/\d+$/.test(url) ? new Response(null, { status: 403 }) : defaultRespond(url));
    for (const id of await actions()) expect(text(await h.admin(id))).toContain("could not be checked");
    expect(await waived()).toBe(0);
  });
});

it("keeps identifiers within Discord's limit", async () => {
  await take(false);
  const id = crypto.randomUUID();
  expect(`admin:confirm-clear:${id}:${id}`.length).toBeLessThanOrEqual(100);
  await h.createGate({ rules: rules("builtin:math=3") });
  for (const { custom_id } of [...buttons(await member()), ...buttons(await stats())]) expect(custom_id.length).toBeLessThanOrEqual(100);
});
