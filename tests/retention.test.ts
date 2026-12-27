import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { changeRole } from "../src/discord/rest";
import { getGateStats, waiveCooldown } from "../src/services/attempts";
import { runCleanup } from "../src/services/cleanup";
import { claimGrant, claimableRoles, findPendingPass, saveProgress } from "../src/services/sessions";
import { BOT_ROLE, createHarness, defaultRespond, GUILD, question, ROLE, USER, type Harness } from "./helpers";

/*
 * 終了した本番の受験の期限（記録は90日、問題と回答・ロールの受け取りは7日）。
 * 定期整理が遅れていても、期限ちょうどから、整理の後と同じように扱うことを確認する。
 */

const [A, B, X] = [ROLE, "300000000000000002", "300000000000000004"];
const LOG = "400000000000000001";
const DAY = 24 * 60 * 60;
const MS = 0.001;
const OTHER_USER = "200000000000000002";

let h: Harness;
let held: Set<string>;
/** 付与か解除を受け取ったときに呼ばれる。応答を返すと、成功の代わりにそれを使う */
let onChange: (roleId: string) => Response | undefined;
const log = vi.spyOn(console, "log").mockImplementation(() => {});

const role = (id: string) => ({ id, position: 1, managed: false, permissions: "0" });
const text = (message: any): string => JSON.stringify(message.data);
const who = () => ({ roles: [...held] });
const denied = () => Response.json({ code: 50013 }, { status: 403 });
const start = () => h.start(who());
const pass = async () => h.finish(await start(), true, who());
const sessions = async () =>
  (await h.d1.prepare("SELECT * FROM quiz_sessions ORDER BY started_at, rowid").all<Record<string, any>>()).results;
const count = (where = "1") => h.d1.prepare(`SELECT count(*) AS n FROM quiz_sessions WHERE ${where}`).first<number>("n");
const changes = () => h.state.requests.filter((r) => /\/members\/\d+\/roles\/\d+$/.test(r.url)).map((r) => `${r.method} ${r.url.split("/").at(-1)}`);
const stats = async () => text(await h.admin(`admin:attempts:${await h.gateId()}`));
const history = async () => text(await h.admin(`admin:member:${await h.gateId()}:${USER}:0`));
/** 前の受験からの経過時間を、終了した時刻から正確に数える */
const setAge = (finishedAt: number, seconds: number) => (h.state.now = new Date(finishedAt + seconds * 1000));

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h = await createHarness();
});
afterAll(() => h.dispose());
beforeEach(async () => {
  await h.reset();
  log.mockClear();
  held = new Set([X]);
  onChange = () => undefined;
  h.state.respond = (url, method) => {
    const roleId = /\/members\/\d+\/roles\/(\d+)$/.exec(url)?.[1];
    if (roleId) {
      const failed = onChange(roleId);
      if (failed) return failed;
      if (method === "PUT") held.add(roleId);
      else held.delete(roleId);
      return new Response(null, { status: 204 });
    }
    if (url.endsWith(`/members/${USER}`)) return Response.json({ roles: [...held] });
    if (/\/guilds\/\d+\/roles$/.test(url)) {
      return Response.json([role(GUILD), role(A), role(B), role(X), { ...role(BOT_ROLE), position: 9, permissions: "268435456" }]);
    }
    return defaultRespond(url);
  };
  await h.seed([question("1"), question("2")]);
  await h.createGate({ showExplanations: true });
});

describe("questions and answers", () => {
  it("stop being shown from exactly 7 days after the end, before and after the cleanup", async () => {
    await h.finish(await start(), false);
    const { id, finished_at } = (await sessions())[0]!;
    const review = async () => text(await h.click(`quiz:review:${id}:0`));
    setAge(finished_at, DAY * 7 - MS);
    expect(await review()).toContain("because 1");

    h.advance(MS);
    expect(await count("questions_snapshot_json = '[]'")).toBe(0);
    const before = await review();
    expect(before).toContain("deleted 7 days after you finish");
    expect(before).toContain("Score: **0 / 2**");
    expect(before).not.toMatch(/because|prompt/);
    await h.scheduled();
    expect(await count("questions_snapshot_json = '[]'")).toBe(1);
    expect(await review()).toBe(before);
  });

  it("are not shown when the deadline passes while the last role is being given", async () => {
    onChange = denied;
    await pass();
    const { finished_at } = (await sessions())[0]!;
    setAge(finished_at, DAY * 7 - 1);
    onChange = () => void h.advance(1);
    const reply = text(await start());
    expect(reply).toContain(`You have been given <@&${A}>`);
    expect(reply).toContain("have expired");
    expect(reply).not.toContain("because");
    // 期限の前に始めた最後の変更は成功しているため、付与済みとして残す
    expect(await sessions()).toMatchObject([{ grant_status: "granted" }]);
  });
});

describe("the whole record", () => {
  it("is treated as deleted from exactly 90 days after the end, before and after the cleanup", async () => {
    await h.finish(await start(), false);
    const { id, finished_at } = (await sessions())[0]!;
    // 期限が待機より先に来ることは設定上ないが、残っている記録で判断が変わらないようにする
    await h.createGate({ cooldownSeconds: DAY * 100 });
    const gate = (await h.db.query.gates.findFirst())!;
    const clear = `admin:clear:${gate.id}:${id}`;
    const look = async () => [text(await h.click(`quiz:review:${id}:0`)), await stats(), await history(), text(await h.admin(clear))];

    setAge(finished_at, DAY * 90 - MS);
    const kept = await look();
    expect(kept[0]).toContain("Score: **0 / 2**");
    expect(kept[1]).toContain("Attempts: **1**");
    expect(kept[2]).toContain("Finished attempts (last 90 days): 1");
    expect(kept[3]).toContain("Clear this cooldown?");
    expect(text(await start())).toContain("You can try this quiz again");
    await h.scheduled();
    expect(await count()).toBe(1);

    h.advance(MS);
    const before = await look();
    expect(before[0]).toContain("attempt has ended");
    expect(before[1]).toContain("Nobody has finished this quiz in the last 90 days");
    expect(before[2]).toContain("No finished attempts in the last 90 days");
    expect(before[2]).toContain("Not waiting");
    expect(before[3]).toContain("Attempt not found");
    expect(await waiveCooldown(h.db, gate, { userId: USER, sessionId: id }, h.state.now)).toBe(false);
    await h.scheduled();
    expect(await count()).toBe(0);
    expect(await look()).toEqual(before);
    await h.scheduled();
    expect(text(await start())).toContain("Question 1 / 2");
  });

  it("does not block a new attempt, and does not take back roles, before the cleanup", async () => {
    await pass();
    expect(held.has(A)).toBe(true);
    const { finished_at } = (await sessions())[0]!;
    setAge(finished_at, DAY * 90);
    h.state.requests = [];
    await h.scheduled();
    expect(changes()).toEqual([]);
    expect(held.has(A)).toBe(true);
    held.delete(A);
    expect(text(await start())).toContain("Question 1 / 2");
  });

  it("counts only the last 90 days in statistics when newer attempts exist", async () => {
    await h.finish(await start(), false);
    h.advance(DAY * 50);
    await h.finish(await start(), true);
    h.advance(DAY * 40);
    const gate = (await h.db.query.gates.findFirst())!;
    const read = () => getGateStats(h.db, gate, h.state.now);
    const before = await read();
    expect(before).toMatchObject({ attempts: 1, passes: 1, members: 1, averageScore: 100 });
    await h.scheduled();
    expect(await read()).toEqual(before);
  });

  it("ends for attempts that ran out of time long ago, counted from their time limit", async () => {
    await h.createGate({ timeLimitSeconds: 300 });
    const old = await h.answer(await start(), true);
    h.advance(300 + DAY * 90);
    expect(text(await h.click(old.data.components[0].components[0].custom_id))).toContain("attempt has ended");
    expect(text(await start())).toContain("Question 1 / 2");
    await h.scheduled();
    expect(await sessions()).toMatchObject([{ status: "in_progress" }]);
  });
});

describe("receiving roles", () => {
  it("works until just before 7 days after passing, and then the quiz can be retaken", async () => {
    onChange = denied;
    const failed = text(await pass());
    const { id, finished_at } = (await sessions())[0]!;
    expect(failed).toContain(`before <t:${finished_at / 1000 + DAY * 7}:f>`);
    const gate = (await h.db.query.gates.findFirst())!;
    const participant = { guildId: GUILD, userId: USER };

    setAge(finished_at, DAY * 7 - MS);
    expect(text(await start())).toContain(`quiz:grant:${id}`);
    const session = (await findPendingPass(h.db, participant, gate, h.state.now))!;
    expect(claimableRoles({ session, gate }, h.state.now)).not.toBeNull();

    h.advance(MS);
    onChange = () => undefined;
    h.state.requests = [];
    expect(await findPendingPass(h.db, participant, gate, h.state.now)).toBeUndefined();
    expect(claimableRoles({ session, gate }, h.state.now)).toBeNull();
    expect(await claimGrant(h.db, id, [], h.state.now)).toBeUndefined();
    for (const action of ["grant", "review"]) {
      const old = text(await h.click(`quiz:${action}:${id}:0`));
      expect(old).toContain("7 days to get your role after passing are over");
      expect(old).not.toContain("quiz:grant");
    }
    expect(changes()).toEqual([]);
    expect(await history()).toContain(`<@&${A}> not given, and the 7 days to get it are over`);

    expect(text(await pass())).toContain(`You have been given <@&${A}>`);
    // 受け取れなかった合格を、後の合格で受け取ったことにしない
    expect((await sessions()).map((s) => s.grant_status)).toEqual(["pending", "granted"]);
    held.delete(A);
    expect(text(await h.click(`quiz:grant:${id}`))).not.toContain("You have been given");
    expect(held.has(A)).toBe(false);
  });

  it("stops a claim that was made before the deadline", async () => {
    onChange = denied;
    await pass();
    const { id, finished_at } = (await sessions())[0]!;
    setAge(finished_at, DAY * 7 - MS);
    const claimed = (await claimGrant(h.db, id, [], h.state.now))!;
    expect(await saveProgress(h.db, claimed, {}, [], h.state.now)).toBe(true);
    expect(await saveProgress(h.db, claimed, {}, [], new Date(finished_at + DAY * 7000))).toBe(false);
  });

  it("keeps the roles already given when only some were, and leaves the old role alone", async () => {
    await h.createGate({ extraRoleIds: [B], removeRoleIds: [X] });
    onChange = (id) => (id === B ? denied() : undefined);
    await pass();
    const { id, finished_at } = (await sessions())[0]!;
    setAge(finished_at, DAY * 7);
    onChange = () => undefined;
    h.state.requests = [];
    const old = text(await h.click(`quiz:grant:${id}`, who()));
    expect(old).toContain("7 days to finish your role changes after passing are over");
    expect(old).toContain(`you were given <@&${A}>`);
    await h.scheduled();
    expect(changes()).toEqual([]);
    expect([...held].sort()).toEqual([A, X]);
    expect(await history()).toContain(`<@&${A}> given, and the 7 days to finish are over`);

    // 再受験すると、残りだけを変更する
    await pass();
    expect(changes()).toEqual([`PUT ${B}`, `DELETE ${X}`]);
  });

  it("does not claim to be finished when only the removal was left", async () => {
    await h.createGate({ removeRoleIds: [X] });
    onChange = (id) => (id === X ? denied() : undefined);
    await pass();
    const { id, finished_at } = (await sessions())[0]!;
    setAge(finished_at, DAY * 7);
    const old = text(await h.click(`quiz:review:${id}:0`, who()));
    expect(old).toContain("days to finish your role changes after passing are over");
    expect(text(await start())).toContain(`If you pass this quiz, <@&${X}> will be removed`);
    expect(await sessions()).toMatchObject([{ grant_status: "pending" }, { status: "in_progress" }]);
  });

  it("makes no further change once the deadline passes in the middle", async () => {
    await h.d1.prepare("INSERT INTO guild_settings (guild_id, attempt_log_channel_id, updated_at) VALUES (?, ?, 0)").bind(GUILD, LOG).run();
    await h.createGate({ extraRoleIds: [B], removeRoleIds: [X] });
    onChange = denied;
    expect(text(await pass())).toContain("Finish my roles");
    const { finished_at } = (await sessions())[0]!;
    await h.d1.prepare("UPDATE quiz_sessions SET grant_failure_logged_at = NULL").run();
    setAge(finished_at, DAY * 7 - 1);
    h.state.requests = [];
    onChange = () => void h.advance(1);
    const reply = text(await start());
    expect(changes()).toEqual([`PUT ${A}`]);
    expect(reply).toContain("are over");
    expect(reply).toContain(`you were given <@&${A}>`);
    expect(reply).not.toMatch(/don't need to take it again|quiz:grant/);
    const [session] = await sessions();
    expect(session).toMatchObject({ grant_status: "pending", grant_claimed_at: null });
    expect(JSON.parse(session!.role_progress_json)[A]).toBe("granted");
    const posted = h.state.requests.find((r) => r.url.includes(`/channels/${LOG}/`))!.init!.body as string;
    expect(posted).toContain("ended while the roles were being updated");
    expect(posted).toContain("has to pass again");
  });

  it("does not wait past the deadline to retry a change", async () => {
    onChange = denied;
    await pass();
    const { finished_at } = (await sessions())[0]!;
    setAge(finished_at, DAY * 7 - 1);
    h.state.requests = [];
    onChange = () => Response.json({}, { status: 429, headers: { "Retry-After": "2" } });
    expect(text(await start())).toContain("Discord is busy");
    expect(changes()).toHaveLength(1);
    expect(h.state.now.getTime()).toBeLessThan(finished_at + DAY * 7000);
  });

  describe.each([
    ["grant", A, "PUT"],
    ["removal", X, "DELETE"],
  ])("when the wait before retrying a %s lasts longer than planned", (_, target, method) => {
    it.each([
      ["a rate limit", () => Response.json({}, { status: 429, headers: { "Retry-After": "2" } })],
      ["a server error", () => new Response(null, { status: 503, headers: { "Retry-After": "2" } })],
      ["a network failure", () => { throw new Error("network"); }],
    ])("does not send it again from exactly the deadline after %s", async (_, fail) => {
      await h.createGate({ removeRoleIds: [X] });
      onChange = (id) => (id === target ? denied() : undefined);
      await pass();
      const { finished_at } = (await sessions())[0]!;
      const before = [...held];
      onChange = fail;
      const attempt = async (msLeft: number) => {
        await h.d1.prepare("UPDATE quiz_sessions SET grant_claimed_at = NULL").run();
        setAge(finished_at, DAY * 7 - msLeft * MS);
        h.state.requests = [];
        h.state.sleeps = [];
        const reply = text(await start());
        return { reply, sent: changes(), planned: h.state.sleeps[0]! };
      };
      // 期限まで余裕があれば、長引いても再試行する
      h.state.oversleepMs = 1000;
      const { sent, planned } = await attempt(20_000);
      expect(sent.length).toBeGreaterThan(1);

      const { reply, sent: last } = await attempt(planned + 1000);
      expect(h.state.now.getTime()).toBe(finished_at + DAY * 7000);
      expect(last).toEqual([`${method} ${target}`]);
      expect(reply).toContain("are over");
      expect([...held]).toEqual(before);
      expect(await sessions()).toMatchObject([{ grant_status: "pending", grant_claimed_at: null }]);
    });
  });

  it("does not send even the first change from exactly the deadline", async () => {
    const send = vi.fn(async () => new Response(null, { status: 204 }));
    const ctx = { env: h.env, now: () => h.state.now, sleep: async () => {}, fetch: send, report: () => {} };
    const change = (deadline: number) =>
      changeRole(ctx, "grant", { guildId: GUILD, userId: USER, roleId: A }, role(A) as Parameters<typeof changeRole>[3], deadline);
    expect(await change(h.state.now.getTime())).not.toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(await change(h.state.now.getTime() + 1)).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("a large backlog of finished attempts", () => {
  const fill = async (n: number, prefix: string, at: number) =>
    h.d1
      .prepare(
        `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?1)
         INSERT INTO quiz_sessions (id, guild_id, user_id, gate_id, status, score, total, started_at, finished_at, questions_snapshot_json, answers_json)
         SELECT ?2 || i, ?3, 'u' || (i % 7), ?4, 'failed', 0, 2, ?5, ?5, '[{"prompt":"secret"}]', '[["a"]]' FROM seq`,
      )
      .bind(n, prefix, GUILD, await h.gateId(), at)
      .run();

  it("is deleted over several runs without holding up other data or affecting statistics", async () => {
    const at = h.state.now.getTime();
    await fill(5000, "old", at);
    await fill(150, "week", at + DAY * 80_000);
    await fill(50, "new", at + DAY * 89_000);
    h.advance(DAY * 90);
    const gate = (await h.db.query.gates.findFirst())!;
    const read = () => getGateStats(h.db, gate, h.state.now);
    expect(await read()).toMatchObject({ attempts: 200 });

    await runCleanup(h.db, h.state.now);
    const first = JSON.parse(log.mock.calls.at(-1)![0]);
    expect(first.expiredAttempts).toBeGreaterThan(1000);
    expect(first.expiredAttempts).toBeLessThan(5000);
    expect(first.unfinished).toContain("expiredAttempts");
    expect(await read()).toMatchObject({ attempts: 200 });

    for (let i = 0; i < 4; i++) await Promise.all([runCleanup(h.db, h.state.now), runCleanup(h.db, h.state.now)]);
    expect(await count()).toBe(200);
    expect(await count("details_cleared_at IS NOT NULL")).toBe(150);
    expect(await count("id LIKE 'new%' AND questions_snapshot_json <> '[]'")).toBe(50);
    expect(await read()).toMatchObject({ attempts: 200 });
  });
});

it("leaves previews and for-fun quizzes to their own 24-hour limit", async () => {
  held = new Set([A]);
  const message = await h.finish(await h.start({ user: OTHER_USER, roles: [A] }), true, { user: OTHER_USER, roles: [A] });
  expect(text(message)).toContain("because 1");
  h.advance(DAY - MS);
  await h.scheduled();
  expect(await count("is_preview = 1")).toBe(1);
  h.advance(MS);
  await h.scheduled();
  expect(await count()).toBe(0);
});
