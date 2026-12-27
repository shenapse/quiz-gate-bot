import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { postTimeouts } from "../src/activity";
import { updateGate } from "../src/services/gates";
import { giveUp, submitAnswer } from "../src/services/sessions";
import { settleTimedOut } from "../src/services/timeouts";
import { createHarness, defaultRespond, GUILD, MANAGE_GUILD, OTHER_GUILD, question, ROLE, rules, USER, type Harness } from "./helpers";

let h: Harness;
const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
vi.spyOn(console, "log").mockImplementation(() => {});
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.dispose());

const LIMIT = 300;
const COOLDOWN = 600;
const DAY = 24 * 60 * 60;
const RESULTS = "500000000000000002";
const ERRORS = "500000000000000001";
const ADMIN = "500000000000000003";
const OTHER_USER = "200000000000000002";
const REQUIRED = "300000000000000005";
/** helpers の createGate は問題数を2に戻すため、3問のまま変更する */
const change = (changes: Parameters<Harness["createGate"]>[0] = {}) => h.createGate({ rules: rules("builtin:math=3"), ...changes });
const EARLY = "ran out of time";

beforeEach(async () => {
  await h.reset();
  await h.seed([question("1"), question("2"), question("3")]);
  await change({ timeLimitSeconds: LIMIT, cooldownSeconds: COOLDOWN, shuffleQuestions: false });
  await h.d1
    .prepare("INSERT INTO guild_settings (guild_id, log_channel_id, attempt_log_channel_id, admin_log_channel_id, updated_at) VALUES (?, ?, ?, ?, 0)")
    .bind(GUILD, ERRORS, RESULTS, ADMIN)
    .run();
  errorLog.mockClear();
});

const text = (message: any): string => JSON.stringify(message.data);
const components = (message: any): any[] => (message.data.components ?? []).flatMap((r: any) => r.components);
const idOf = (message: any, label: string): string => components(message).find((c) => c.label === label)?.custom_id;
const first = (message: any): string => components(message)[0].custom_id;
const sessions = async () =>
  (await h.d1.prepare("SELECT * FROM quiz_sessions ORDER BY started_at, rowid").all<Record<string, any>>()).results;
const unix = () => h.state.now.getTime() / 1000;
const act = async (action: string, options = {}) => h.admin(`admin:${action}:${await h.gateId()}`, options);
const posts = (channel: string): any[] =>
  h.state.requests
    .filter((r) => r.method === "POST" && r.url.endsWith(`/channels/${channel}/messages`))
    .map((r) => JSON.parse(r.init!.body as string));
/** 投稿をまとめたものも含めた、ログに載った受験の説明 */
const results = (): string[] => posts(RESULTS).flatMap((p) => p.embeds.map((e: any) => e.description));
const quit = async (message: any, who = {}) => h.click(idOf(await h.click(idOf(message, "Give up"), who), "Give up"), who);

describe("the time limit setting", () => {
  it("is off by default, and changed and cleared from the settings, the panel and the admin log included", async () => {
    await change({ timeLimitSeconds: null });
    await act("channel", {
      values: ["400000000000000001"],
      data: { component_type: 8, resolved: { channels: { "400000000000000001": { id: "400000000000000001", permissions: "3072" } } } },
    });
    expect(JSON.stringify(posts("400000000000000001"))).not.toContain("Time limit");
    const settings = await act("conditions");
    expect(settings.data.components).toHaveLength(5);
    const screen = await h.admin(idOf(settings, "Time limit: None"));
    const menu = components(screen)[0];
    expect(menu.options.map((o: any) => o.value)).toEqual(["0", "300", "600", "900", "1800", "3600"]);
    expect(menu.options.find((o: any) => o.default).value).toBe("0");

    const edits = () => h.state.requests.filter((r) => r.method === "PATCH" && r.url.includes("/channels/")).map((r) => r.init!.body as string);
    const saved = await h.admin(menu.custom_id, { values: ["900"] });
    expect(text(saved)).toContain("Updated 1 start panel");
    expect(components(saved)[0].options.find((o: any) => o.default).value).toBe("900");
    expect(edits().at(-1)).toContain("**Time limit:** 15 minutes");
    expect(text(await act("gate"))).toContain("Time limit: 15 minutes");
    await h.admin(menu.custom_id, { values: ["0"] });
    expect(edits().at(-1)).not.toContain("Time limit");
    expect(await h.d1.prepare("SELECT time_limit_seconds AS n FROM gates").first("n")).toBeNull();
    expect(posts(ADMIN).slice(1).map((p) => p.embeds[0].description.split("\n").at(-1))).toEqual([
      "Time limit: None → 15 minutes",
      "Time limit: 15 minutes → None",
    ]);
  });

  it("rejects made-up values and people without permission", async () => {
    for (const value of ["1", "-300", "x", "86400", ""]) {
      expect(text(await act("set-time-limit", { values: [value] }))).toContain("not valid");
    }
    expect(text(await act("set-time-limit", { values: ["600"], who: { permissions: "0" } }))).toContain("Manage Server");
    expect(text(await act("set-time-limit", { values: ["600"], who: { guild: OTHER_GUILD } }))).toContain("not found");
    h.state.respond = (url) => (/\/roles\/\d+$/.test(url) ? Response.json({ id: ROLE, permissions: "268435456" }) : defaultRespond(url));
    expect(text(await act("set-time-limit", { values: ["600"] }))).toContain("You cannot manage this gate");
    expect(await h.d1.prepare("SELECT time_limit_seconds AS n FROM gates").first("n")).toBe(LIMIT);
  });

  it("invalidates attempts in progress when it changes", async () => {
    const message = await h.start();
    await act("set-time-limit", { values: ["0"] });
    expect(text(await h.answer(message, true))).toContain("attempt has ended");
    expect(text(await h.start())).not.toContain("Time runs out");
    h.advance(DAY - 1);
    expect((await h.start()).type).toBe(4);
    expect(await sessions()).toMatchObject([{ status: "in_progress", expires_at: null }]);
    expect(results()).toEqual([]);
  });
});

describe("running out of time", () => {
  it("rejects answers from exactly the deadline, which resuming does not extend", async () => {
    const deadline = unix() + LIMIT;
    let message = await h.start();
    expect(text(message)).toContain(`Time runs out <t:${deadline}:R> (<t:${deadline}:T>)`);
    h.advance(LIMIT - 1);
    message = await h.answer(message, true);
    const resumed = await h.start();
    expect(resumed.data.content).toBe("Picking up where you left off.");
    expect(text(resumed)).toContain(`<t:${deadline}:R>`);
    h.advance(0.999);
    message = await h.answer(resumed, true);
    expect(text(message)).toContain("Question 3 / 3");

    h.advance(0.001);
    // 全問正解になる回答でも、期限ちょうどなら合格にしない
    const late = await h.answer(message, true);
    expect(text(late)).toContain("Time ran out");
    expect(text(late)).toContain("Score: **2 / 3** (2 answered)");
    expect(text(late)).toContain(`<t:${deadline + COOLDOWN}:R>`);
    expect(components(late)).toEqual([]);
    expect(h.grants()).toHaveLength(0);
    expect(await sessions()).toMatchObject([
      { status: "failed", end_reason: "timed_out", finished_at: deadline * 1000, score: 2, current_index: 2, role_id: null, grant_status: null },
    ]);
  });

  it("does not pass, even when the score is already high enough", async () => {
    await change({ passType: "percentage", passThreshold: 50 });
    let message = await h.answer(await h.answer(await h.start(), true), true);
    h.advance(LIMIT);
    message = await h.answer(message, true);
    expect(text(message)).toContain("Not passed this time");
    await h.click(`quiz:grant:${(await sessions())[0]!.id}`);
    expect(h.grants()).toHaveLength(0);
  });

  it("counts the cooldown from the deadline, however late the member comes back", async () => {
    await h.start();
    h.advance(LIMIT + 100);
    const waiting = text(await h.start());
    expect(waiting).toContain(EARLY);
    expect(waiting).toContain(`<t:${unix() - 100 + COOLDOWN}:R>`);
    h.advance(COOLDOWN - 101);
    expect(text(await h.start())).toContain("You can try this quiz again");
    h.advance(1);
    const next = await h.start();
    expect(next.data.content).toBeUndefined();
    expect(text(next)).toContain(`<t:${unix() + LIMIT}:R>`);
    expect(results()).toHaveLength(1);
  });

  it("starts a new attempt and says so when the cooldown is already over", async () => {
    const old = await h.answer(await h.start(), true);
    h.advance(LIMIT + COOLDOWN);
    const next = await h.start();
    expect(next.data.content).toContain("This is a new attempt");
    expect(text(next)).toContain("Question 1 / 3");
    // 前の受験の古いボタンは、新しい受験に影響せず、過ぎた待機も案内しない
    const stale = text(await h.answer(old, true));
    expect(stale).toContain("Time ran out");
    expect(stale).toContain("To try again, press");
    expect((await sessions()).map((s) => [s.status, s.current_index])).toEqual([["failed", 1], ["in_progress", 0]]);
  });

  it("is settled and logged once, however many buttons are pressed at once", async () => {
    const message = await h.start();
    h.advance(LIMIT);
    const shown = await Promise.all([
      h.answer(message, true),
      h.answer(message, true),
      h.click(idOf(message, "Give up")),
      h.click(`quiz:giveup-yes:${first(message).split(":")[2]}:0`),
      h.start(),
      h.scheduled(),
    ]);
    for (const reply of shown.slice(0, 4)) expect(text(reply)).toContain("Time ran out");
    expect(text(shown[4])).toContain(EARLY);
    await h.scheduled();
    expect(await sessions()).toMatchObject([{ status: "failed", end_reason: "timed_out", timeout_log_pending: 0 }]);
    expect(results()).toHaveLength(1);
    expect(results()[0]).toContain("Reason: ⌛ Ran out of time (0 of 3 answered)");
    expect(results()[0]).toContain(`Finished: <t:${unix()}:F>`);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it("is detected when the deadline passes between the check and the write", async () => {
    await h.start();
    const [{ id, expires_at }] = (await sessions()) as [Record<string, any>];
    const member = { guildId: GUILD, userId: USER, roles: [] };
    for (const run of [submitAnswer, giveUp] as const) {
      await h.d1.prepare("UPDATE quiz_sessions SET status = 'in_progress', end_reason = NULL, finished_at = NULL").run();
      const times = [expires_at - 1, expires_at];
      const settled: string[] = [];
      const ctx = {
        db: h.db,
        now: () => new Date(times.shift() ?? expires_at),
        rng: Math.random,
        onTimedOut: (ids: string[]) => void settled.push(...ids),
      };
      const result = await run(ctx, member, { sessionId: id, questionIndex: 0, choiceIndexes: [0] });
      expect(result).toMatchObject({ justFinished: false, session: { status: "failed", endReason: "timed_out", currentIndex: 0 } });
      expect(settled).toEqual([id]);
    }
  });

  it("applies while the gate is paused, where attempts can still be continued", async () => {
    const message = await h.start();
    await act("pause");
    h.advance(LIMIT - 1);
    const second = await h.answer(message, true);
    expect(text(second)).toContain("Question 2 / 3");
    h.advance(1);
    expect(text(await h.start())).toContain("is paused");
    expect(await sessions()).toMatchObject([{ end_reason: "timed_out" }]);
    expect(results()).toHaveLength(1);
    expect(text(await h.answer(second, true))).toContain("can't try again until it is resumed");
  });

  it("before a change to the gate still counts, but an attempt cut short by the change does not", async () => {
    await h.start();
    h.advance(100);
    await h.start({ user: OTHER_USER });
    h.advance(LIMIT - 100);
    await act("cooldown", { values: ["3600"] });
    expect(await sessions()).toMatchObject([
      { user_id: USER, status: "failed", end_reason: "timed_out" },
      { user_id: OTHER_USER, status: "in_progress" },
    ]);
    h.advance(LIMIT);
    await h.scheduled();
    expect(results()).toHaveLength(1);
    expect(results()[0]).toContain(USER);
    expect(text(await h.start())).toContain("You can try this quiz again");
    expect(text(await h.start({ user: OTHER_USER }))).toContain("Question 1 / 3");
  });

  it("is not lost when the change to the gate itself is refused as outdated", async () => {
    const stale = (await h.db.query.gates.findFirst())!;
    await change({ title: "Changed" });
    await h.start();
    h.advance(LIMIT);
    expect(await updateGate(h.db, stale, { title: "Old" }, h.state.now)).toBeUndefined();
    expect(await sessions()).toMatchObject([{ end_reason: "timed_out" }]);
  });
});

describe("attempts nobody comes back to", () => {
  it("are failed at their deadline and logged by the scheduled cleanup, not deleted", async () => {
    await h.answer(await h.start(), true);
    const deadline = h.state.now.getTime() + LIMIT * 1000;
    h.advance(LIMIT - 0.001);
    await h.scheduled();
    expect(await sessions()).toMatchObject([{ status: "in_progress" }]);
    h.advance(DAY * 2);
    await h.scheduled();
    await h.scheduled();
    expect(await sessions()).toMatchObject([{ status: "failed", end_reason: "timed_out", finished_at: deadline, timeout_log_pending: 0 }]);
    expect(results()).toHaveLength(1);
    expect(results()[0]).toContain(`Finished: <t:${deadline / 1000}:F>`);
    expect(results()[0]).toContain("**1 / 3** (33.3%)");
    expect(JSON.stringify(posts(RESULTS))).not.toMatch(/prompt|because/);
  });

  it("still have their questions cleared after 7 days, and are deleted at 24 hours if the gate changed", async () => {
    await h.start();
    h.advance(LIMIT + DAY * 7);
    await h.scheduled();
    expect(await sessions()).toMatchObject([{ status: "failed", questions_snapshot_json: "[]" }]);
    await h.start({ user: OTHER_USER });
    await change();
    h.advance(DAY);
    await h.scheduled();
    expect(await sessions()).toHaveLength(1);
  });

  it("are included in statistics and history right away", async () => {
    await h.answer(await h.start(), true);
    h.advance(LIMIT);
    const stats = text(await act("attempts"));
    expect(stats).toContain("Attempts: **1**");
    expect(stats).toContain("Average score: **33.3%**");
    expect(stats).toContain("count as not passed");
    await quit(await h.start({ user: OTHER_USER }), { user: OTHER_USER });
    const member = async (user: string) => h.admin(`admin:member:${await h.gateId()}:${user}:0`);
    const history = await member(USER);
    expect(text(history)).toContain("⌛ ran out of time");
    expect(text(history)).toContain("In progress: None");
    expect(text(history)).toContain(`⏳ until <t:${unix() + COOLDOWN}:f>`);
    expect(text(await member(OTHER_USER))).toContain("🏳️ gave up");
    // 時間切れによる待機も解除できる
    await h.admin(idOf(await h.admin(idOf(history, "Clear cooldown")), "Clear cooldown"));
    expect(text(await h.start())).toContain("Question 1 / 3");
    expect(text(await member(USER))).toContain(`time runs out <t:${unix() + LIMIT}:R>`);
  });

  it("are grouped into few posts, and only posted if the log is on", async () => {
    const gateId = await h.gateId();
    const fill = (prefix: string, count: number) =>
      h.d1
        .prepare(
          `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?1)
           INSERT INTO quiz_sessions (id, guild_id, user_id, gate_id, gate_revision, status, total, started_at, expires_at, questions_snapshot_json, answers_json)
           SELECT ?2 || i, ?3, ?2 || i, ?4, (SELECT revision FROM gates), 'in_progress', 3, ?5, ?6, '[]', '[]' FROM seq`,
        )
        .bind(count, prefix, GUILD, gateId, h.state.now.getTime(), h.state.now.getTime() + 1000)
        .run();
    await change({ title: "*".repeat(100) });
    await fill("a", 105);
    h.advance(1);
    await h.scheduled();
    expect(posts(RESULTS).map((p) => p.embeds.length)).toEqual(Array(8).fill(10));
    for (const post of posts(RESULTS)) {
      const size = post.embeds.reduce((n: number, e: any) => n + e.title.length + e.description.length + e.footer.text.length, 0);
      expect(size).toBeLessThanOrEqual(6000);
    }
    await h.scheduled();
    expect(new Set(results().map((r) => /`(a\d+)`/.exec(r)![1])).size).toBe(105);
    expect(results()).toHaveLength(105);

    await h.d1.prepare("UPDATE guild_settings SET attempt_log_channel_id = NULL").run();
    await fill("b", 1);
    h.advance(1);
    await h.scheduled();
    await h.d1.prepare("UPDATE guild_settings SET attempt_log_channel_id = ?").bind(RESULTS).run();
    await h.scheduled();
    expect(results()).toHaveLength(105);
  });

  it("are not posted from exactly 90 days after their deadline, even if the cleanup is behind", async () => {
    await h.start();
    await h.start({ user: OTHER_USER });
    const deadline = h.state.now.getTime() + LIMIT * 1000;
    h.advance(LIMIT);
    await settleTimedOut(h.db, h.state.now, undefined);
    await h.d1.prepare("UPDATE quiz_sessions SET finished_at = finished_at + 1 WHERE user_id = ?").bind(OTHER_USER).run();
    expect(await sessions()).toMatchObject([{ timeout_log_pending: 1 }, { timeout_log_pending: 1 }]);

    // 古い記録の削除が追いつかないまま、投稿だけが行われる
    h.state.now = new Date(deadline + DAY * 90_000);
    const boundary = {
      env: h.env,
      db: h.db,
      now: () => h.state.now,
      sleep: async () => {},
      fetch: async (url: string, init?: RequestInit) => {
        h.state.requests.push({ url, method: init?.method ?? "GET", init });
        return defaultRespond(url);
      },
    };
    await postTimeouts(boundary, () => () => {});
    expect(results()).toHaveLength(1);
    expect(results()[0]).toContain(OTHER_USER);
    await postTimeouts(boundary, () => () => {}, (await sessions()).map((s) => s.id));
    expect(results()).toHaveLength(1);
  });

  it("are recorded even if the log cannot be posted, which is reported once", async () => {
    await h.start();
    h.advance(LIMIT);
    h.state.respond = (url) => (url.includes(`/channels/${RESULTS}/`) ? Response.json({ code: 50001 }, { status: 403 }) : defaultRespond(url));
    await h.scheduled();
    await h.scheduled();
    expect(await sessions()).toMatchObject([{ end_reason: "timed_out" }]);
    expect(posts(ERRORS).map((p) => p.embeds[0].title)).toEqual(["⚠️ Could not post to the quiz results log"]);
  });

  it("are found through an index", async () => {
    const plan = await h.d1
      .prepare("EXPLAIN QUERY PLAN SELECT id FROM quiz_sessions WHERE timeout_log_pending = 1 AND finished_at > 0 ORDER BY finished_at LIMIT 80")
      .all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join()).toContain("quiz_sessions_timeout_log_idx");
  });
});

describe("giving up", () => {
  it("asks first, and can be cancelled without losing progress", async () => {
    const second = await h.answer(await h.start(), true);
    const confirm = await h.click(idOf(second, "Give up"));
    expect(confirm.type).toBe(7);
    expect(text(confirm)).toContain("wait **10 minutes**");
    expect(text(confirm)).toContain("Time runs out");
    expect(await sessions()).toMatchObject([{ status: "in_progress" }]);
    const back = await h.click(idOf(confirm, "Keep going"));
    expect(back.data.embeds).toEqual(second.data.embeds);
    expect(await sessions()).toMatchObject([{ status: "in_progress", current_index: 1 }]);
  });

  it("counts as not passed from that moment, once, even with a passing score", async () => {
    await change({ passType: "percentage", passThreshold: 30, timeLimitSeconds: null });
    const second = await h.answer(await h.start(), true);
    const confirm = await h.click(idOf(second, "Give up"));
    h.advance(60);
    const id = idOf(confirm, "Give up");
    const shown = await Promise.all([h.click(id), h.click(id), h.click(id)]);
    for (const reply of [...shown, await h.answer(second, true), await h.click(idOf(second, "Give up")), await h.click(idOf(confirm, "Keep going"))]) {
      expect(text(reply)).toContain("You gave up");
      expect(text(reply)).toContain(`<t:${unix() + COOLDOWN}:R>`);
    }
    expect(await sessions()).toMatchObject([
      { status: "failed", end_reason: "gave_up", finished_at: h.state.now.getTime(), current_index: 1, grant_status: null },
    ]);
    expect(h.grants()).toHaveLength(0);
    expect(results()).toHaveLength(1);
    expect(results()[0]).toContain("Reason: 🏳️ Gave up (1 of 3 answered)");
    expect(text(await h.start())).toContain("You can try this quiz again");
  });

  it("does nothing from a confirmation that is older than the latest answer", async () => {
    const message = await h.start();
    const confirm = await h.click(idOf(message, "Give up"));
    await h.answer(message, true);
    expect(text(await h.click(idOf(confirm, "Give up")))).toContain("Question 2 / 3");
    const sessionId = first(message).split(":")[2];
    for (const suffix of ["", ":x", ":0"]) await h.click(`quiz:giveup-yes:${sessionId}${suffix}`);
    expect(await sessions()).toMatchObject([{ status: "in_progress", current_index: 1 }]);
  });

  it("and answering at the same time have one outcome", async () => {
    const message = await h.start();
    const confirm = await h.click(idOf(message, "Give up"));
    await Promise.all([h.click(idOf(confirm, "Give up")), h.answer(message, true)]);
    const [session] = await sessions();
    expect([["failed", 0], ["in_progress", 1]]).toContainEqual([session!.status, session!.current_index]);
  });

  it("is only possible for one's own attempt, and not after the gate changed", async () => {
    const message = await h.start();
    const confirm = await h.click(idOf(message, "Give up"));
    for (const who of [{ user: OTHER_USER }, { guild: OTHER_GUILD }]) {
      for (const id of [idOf(message, "Give up"), idOf(confirm, "Give up"), idOf(confirm, "Keep going")]) {
        expect(text(await h.click(id, who))).toContain("attempt has ended");
      }
    }
    await change({ title: "Changed" });
    expect(text(await h.click(idOf(confirm, "Give up")))).toContain("attempt has ended");
    expect(await sessions()).toMatchObject([{ status: "in_progress" }]);
    expect(results()).toEqual([]);
  });

  it("works while paused and without the required role", async () => {
    await change({ requiredRoleId: REQUIRED });
    const message = await h.start({ roles: [REQUIRED] });
    await act("pause");
    expect(text(await h.click(idOf(message, "Give up")))).toContain("is paused");
    expect(text(await quit(message))).toContain("You gave up");
  });
});

describe("answers of an attempt that ended early", () => {
  const end = {
    "running out of time": async (message: any, who = {}) => {
      h.advance(LIMIT);
      return h.answer(message, true, who);
    },
    "giving up": quit,
  };
  it.each(Object.entries(end))("are shown only for answered questions after %s", async (_, finish) => {
    await change({ showExplanations: true });
    const message = await h.answer(await h.start(), false);
    const shown = await finish(message);
    const id = (await sessions())[0]!.id;
    for (const reply of [shown, await h.click(`quiz:review:${id}:5`), await h.answer(message, true)]) {
      expect(text(reply)).toContain("because 1");
      expect(text(reply)).toContain("Unanswered questions (2) and their answers are not shown");
      expect(text(reply)).not.toMatch(/prompt [23]|because [23]/);
    }
  });

  it.each(Object.entries(end))("are not shown at all if nothing was answered before %s", async (_, finish) => {
    await change({ showExplanations: true });
    const shown = await finish(await h.start());
    expect(shown.data.embeds).toHaveLength(1);
    expect(text(shown)).not.toMatch(/prompt|because|Correct answer/);
    expect(text(shown)).toContain("Unanswered questions (3)");
  });

  it("stay hidden in previews too", async () => {
    const who = { permissions: MANAGE_GUILD };
    const shown = await quit(await h.answer(await act("preview"), true, who), who);
    expect(text(shown)).toContain("because 1");
    expect(text(shown)).not.toMatch(/prompt [23]|because [23]/);
  });
});

describe("previews and for-fun quizzes", () => {
  it("have the time limit and can be given up, without affecting anything", async () => {
    const manager = { permissions: MANAGE_GUILD };
    const member = { roles: [ROLE] };
    for (const [start, who] of [[() => act("preview"), manager], [() => h.start(member), member]] as const) {
      expect(text(await h.click(idOf(await start(), "Give up"), who))).toContain("there is no cooldown");
      const gaveUp = text(await quit(await start(), who));
      expect(gaveUp).toContain("You gave up");
      expect(gaveUp).toContain("no cooldown is recorded");
      expect(gaveUp).not.toContain("counts as not passed");
      const message = await start();
      expect(text(message)).toContain(`<t:${unix() + LIMIT}:R>`);
      h.advance(LIMIT);
      expect(text(await h.answer(message, true, who))).toContain("Time ran out");
    }
    const abandoned = await h.start(member);
    h.advance(LIMIT);
    await h.scheduled();
    expect(await sessions()).toMatchObject(Array(7).fill({ is_preview: 1, timeout_log_pending: 0 }));
    expect(results()).toEqual([]);
    expect(text(await act("attempts"))).toContain("Nobody has finished");
    expect(text(await h.start())).toContain("Question 1 / 3");
    expect(text(await h.click(first(abandoned), member))).toContain("Time ran out");
  });

  it("of a manager who lost permission cannot be given up or looked at", async () => {
    const message = await act("preview");
    for (const id of [idOf(message, "Give up"), `quiz:giveup-yes:${first(message).split(":")[2]}:0`]) {
      expect(text(await h.click(id))).toContain("Manage Server");
    }
    expect(await sessions()).toMatchObject([{ status: "in_progress" }]);
  });
});

describe("the question screen", () => {
  it("shows progress by the number of answered questions", async () => {
    let message = await h.start();
    for (const bar of ["▱▱▱ 0 of 3 answered", "▰▱▱ 1 of 3 answered", "▰▰▱ 2 of 3 answered"]) {
      expect(text(message)).toContain(bar);
      message = await h.answer(message, true);
    }
    expect(text(message)).toContain("▰▰▰ 3 of 3 answered");
    expect(text(await h.submitQuiz(message))).toContain("🎉 Passed");
  });

  it("stays within Discord's limits with 50 of the longest questions", async () => {
    const choices = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, label: String(i).padEnd(100, "x") }));
    for (const [n, type] of [[5, "single"], [25, "single"], [25, "multiple"]] as const) {
      await h.reset();
      await h.seed(Array.from({ length: 50 }, (_, i) => question(`${i}`, "math", { type, prompt: "p".repeat(1500), choices: choices(n), answers: ["c0"] })));
      await h.createGate({ title: "t".repeat(100), rules: rules("builtin:math=50"), timeLimitSeconds: 3600 });
      const message = await h.start();
      const sessionId = first(message).split(":")[2];
      await h.d1.prepare("UPDATE quiz_sessions SET current_index = 49").run();
      const last = await h.click(`quiz:resume:${sessionId}`);
      expect(text(last)).toContain(`${"▰".repeat(9)}▱ 49 of 50 answered`);
      expect(last.data.embeds[0].description.length).toBeLessThanOrEqual(4096);
      expect(last.data.components).toHaveLength(2);
      for (const { components: row } of last.data.components) expect(row.length).toBeLessThanOrEqual(5);
      const ids = [...components(last), ...components(await h.click(idOf(last, "Give up")))].map((c) => c.custom_id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids) expect(id.length).toBeLessThanOrEqual(100);
      const menu = components(last)[0];
      if (menu.type === 3) expect(menu.options).toHaveLength(25);
    }
  });
});
