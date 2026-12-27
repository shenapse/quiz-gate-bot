import { drizzle } from "drizzle-orm/d1";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../src/db/schema";
import worker from "../src/index";
import { getGateStats, getMemberAttempts } from "../src/services/attempts";
import { runCleanup } from "../src/services/cleanup";
import { claimPanelPost } from "../src/services/gates";
import { recordPanel } from "../src/services/orphans";
import { createConfirmation } from "../src/services/pack-changes";
import { claimMention } from "../src/services/settings";
import { createHarness, defaultRespond, GUILD, question, ROLE, USER, type Harness } from "./helpers";

let h: Harness;
const log = vi.spyOn(console, "log").mockImplementation(() => {});
const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.dispose());
beforeEach(async () => {
  await h.reset();
  await h.seed([question("1"), question("2")]);
  await h.createGate({ showExplanations: true });
  log.mockClear();
  errorLog.mockClear();
});

const DAY = 24 * 60 * 60;
const OTHER_USER = "200000000000000002";
const text = (message: any): string => JSON.stringify(message.data);
/** Cron Triggers と同じ入口から実行し、ログに残した内容を返す */
const clean = async (env = h.env) => {
  log.mockClear();
  await worker.scheduled({ scheduledTime: h.state.now.getTime(), cron: "", noRetry: () => {} }, env);
  expect(log).toHaveBeenCalledTimes(1);
  return JSON.parse(log.mock.calls[0]![0]);
};
const nothing = { timedOutAttempts: 0, expiredSessions: 0, expiredAttempts: 0, clearedDetails: 0, packConfirmations: 0, alertMentions: 0, panelPosts: 0, unfinished: [], failed: [] };
const sessions = async () =>
  (await h.d1.prepare("SELECT * FROM quiz_sessions ORDER BY started_at, rowid").all<Record<string, any>>()).results;
const count = (table: string, where = "1") => h.d1.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).first<number>("n");
const failGrant = () => {
  h.state.respond = (url) =>
    /\/members\/\d+\/roles\/\d+$/.test(url) ? Response.json({ code: 50013 }, { status: 403 }) : defaultRespond(url);
};
/** 終了した本番の受験を n 件、または受験中のプレビューを n 件入れる */
const fill = async (n: number, { preview, at }: { preview: boolean; at: number }) =>
  h.d1
    .prepare(
      `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?1)
       INSERT INTO quiz_sessions (id, guild_id, user_id, gate_id, is_preview, status, score, total, started_at, finished_at, questions_snapshot_json, answers_json)
       SELECT ?2 || i, ?3, 'u' || (i % 7), ?4, ?5, ?6, i % 3, 2, ?7, ?7, '[{"prompt":"secret prompt"}]', '[["a"]]' FROM seq`,
    )
    .bind(n, preview ? "p" : "f", GUILD, await h.gateId(), Number(preview), preview ? "in_progress" : "failed", at)
    .run();

describe("expired attempts", () => {
  it("are deleted from exactly 24 hours after the start, as are previews and for-fun quizzes", async () => {
    const attempt = await h.answer(await h.start(), true);
    const preview = await h.admin(`admin:preview:${await h.gateId()}`);
    const who = { user: OTHER_USER, roles: [ROLE] };
    const practice = await h.finish(await h.start(who), true, who);
    expect(text(practice)).toContain("because 1");
    expect((await sessions()).map((s) => [s.is_preview, s.status])).toEqual([[0, "in_progress"], [1, "in_progress"], [1, "passed"]]);

    h.advance(DAY - 0.001);
    expect(await clean()).toMatchObject(nothing);
    expect(await count("quiz_sessions")).toBe(3);
    expect(text(await h.start())).toContain("Picking up where you left off");

    h.advance(0.001);
    expect(await clean()).toMatchObject({ ...nothing, expiredSessions: 3 });
    expect(await count("quiz_sessions")).toBe(0);

    // 残っている画面のボタンを押しても、終了したことを案内する
    for (const old of [attempt, preview]) {
      expect(text(await h.click(old.data.components[0].components[0].custom_id, { permissions: "8" }))).toContain("attempt has ended");
    }
    expect(text(await h.start())).toContain("Question 1 / 2");
  });

  it("do not include finished attempts, whatever their result", async () => {
    await h.finish(await h.start(), false);
    failGrant();
    await h.finish(await h.start({ user: OTHER_USER }), true, { user: OTHER_USER });
    const before = await sessions();
    h.advance(DAY * 2);
    expect(await clean()).toMatchObject(nothing);
    expect(await sessions()).toEqual(before);
  });
});

describe("questions and answers of finished attempts", () => {
  it("are cleared from exactly 7 days after the end, keeping everything else", async () => {
    const first = await h.start();
    h.advance(3600);
    // 開始ではなく終了からの日数で判断する
    await h.finish(first, false);
    const [before] = await sessions();
    h.advance(DAY * 7 - 0.001);
    expect(await clean()).toMatchObject(nothing);
    expect(await sessions()).toEqual([before]);

    h.advance(0.001);
    expect(await clean()).toMatchObject({ ...nothing, clearedDetails: 1 });
    const cleared = { ...before, questions_snapshot_json: "[]", answers_json: "[]", details_cleared_at: h.state.now.getTime() };
    expect(await sessions()).toEqual([cleared]);

    // 重ねて実行しても、消去した時刻も含めて何も変わらない
    h.advance(DAY);
    expect(await clean()).toMatchObject(nothing);
    expect(await sessions()).toEqual([cleared]);
  });

  it("do not affect statistics, history or cooldowns", async () => {
    await h.finish(await h.start(), false);
    h.advance(601);
    await h.finish(await h.start(), true);
    await h.finish(await h.start({ user: OTHER_USER }), false, { user: OTHER_USER });
    const gate = (await h.createGate({ showExplanations: true, cooldownSeconds: DAY * 60 }))!;
    h.advance(DAY * 8);
    const read = async () => [
      await getGateStats(h.db, gate, h.state.now),
      await getMemberAttempts(h.db, gate, USER, 0, h.state.now),
      await getMemberAttempts(h.db, gate, OTHER_USER, 0, h.state.now),
      await h.start({ user: OTHER_USER }),
    ];
    const before = await read();
    expect(before[0]).toMatchObject({ members: 2, attempts: 3, passes: 1 });
    expect(text(before[3])).toContain("You can try this quiz again");
    expect(await clean()).toMatchObject({ clearedDetails: 3 });
    expect(await read()).toEqual(before);

    const waive = `admin:confirm-clear:${gate.id}:${(before[2] as any).cooldown.sessionId}`;
    await h.admin(waive);
    expect(text(await h.start({ user: OTHER_USER }))).toContain("Question 1 / 2");
  });

  it("say on the old result that they have expired, only where they used to be shown", async () => {
    const question = await h.start();
    const failed = await h.finish(question, false);
    expect(text(failed)).toContain("because 1");
    const id = (await sessions())[0]!.id;
    h.advance(DAY * 7);
    await clean();

    for (const old of [`quiz:review:${id}:0`, `quiz:review:${id}:3`, `quiz:grant:${id}`, `quiz:ans:${id}:0:0`, `quiz:ans:${id}:1:0`]) {
      const shown = await h.click(old);
      expect(text(shown)).toContain("Score: **0 / 2**");
      expect(text(shown)).toContain("Not passed this time");
      expect(text(shown)).toContain("have expired");
      expect(shown.data.components).toEqual([]);
    }
    await h.createGate({ showExplanations: false });
    expect(text(await h.click(`quiz:review:${id}:0`))).not.toContain("have expired");
    expect(errorLog).not.toHaveBeenCalled();
  });

  it.each(["panel", "button"])("can be gone in the database while the role is still pending, but it can no longer be received from the %s", async (from) => {
    failGrant();
    await h.finish(await h.start(), true);
    const id = (await sessions())[0]!.id;
    h.advance(DAY * 7);
    expect(await clean()).toMatchObject({ clearedDetails: 1 });
    expect((await sessions())[0]).toMatchObject({ status: "passed", grant_status: "pending", role_id: ROLE, score: 2 });

    h.state.respond = defaultRespond;
    h.state.requests = [];
    const reply = text(await (from === "panel" ? h.start() : h.click(`quiz:grant:${id}`)));
    expect(reply).toContain(from === "panel" ? "Question 1 / 2" : "7 days to get your role after passing are over");
    expect(reply).not.toContain("quiz:grant");
    expect(h.grants()).toHaveLength(0);
  });
});

describe("other temporary data", () => {
  it("is deleted once it no longer has any effect", async () => {
    const confirmation = { guildId: GUILD, userId: USER, packId: "p", packRevision: 1, breakingGates: [], upload: { slug: "secret" } as never };
    const { now } = h.state;
    const gateId = await h.gateId();
    await createConfirmation(h.db, confirmation, now);
    await claimMention(h.db, GUILD, "key", now);
    await claimPanelPost(h.db, gateId, "1", now);
    await recordPanel(h.db, { messageId: "1", channelId: "1", guildId: GUILD, gateId }, null, now, true);

    const steps: [string, string, number][] = [["pack_confirmations", "packConfirmations", 900], ["alert_mentions", "alertMentions", 3600], ["panel_posts", "panelPosts", 30]];
    for (const [table, name, seconds] of steps.sort((a, b) => a[2] - b[2])) {
      h.state.now = new Date(now.getTime() + seconds * 1000 - 1);
      expect(await clean()).toMatchObject(nothing);
      expect(await count(table)).toBe(1);
      h.advance(0.001);
      expect(await clean()).toMatchObject({ ...nothing, [name]: 1 });
      expect(await count(table)).toBe(0);
    }
    expect(await count("gates")).toBe(1);
    expect(await count("questions")).toBe(2);
  });
});

describe("a large backlog", () => {
  it("is worked through over several runs, without one kind of data holding up another", async () => {
    const at = h.state.now.getTime();
    await fill(5000, { preview: true, at });
    await fill(150, { preview: false, at });
    h.advance(DAY * 8);

    const first = await clean();
    expect(first).toMatchObject({ clearedDetails: 150, unfinished: ["expiredSessions"] });
    expect(first.expiredSessions).toBeGreaterThan(3000);
    expect(await count("quiz_sessions", "is_preview = 1")).toBe(5000 - first.expiredSessions);

    expect(await clean()).toMatchObject({ ...nothing, expiredSessions: 5000 - first.expiredSessions });
    expect(await count("quiz_sessions")).toBe(150);
    expect(await count("quiz_sessions", "questions_snapshot_json <> '[]' OR answers_json <> '[]'")).toBe(0);
    expect(await clean()).toMatchObject(nothing);
  });

  it("stays within the free plan's query limit and never scans or sorts the large tables", async () => {
    const at = h.state.now.getTime();
    await fill(5000, { preview: true, at });
    h.advance(DAY * 8);
    const queries: { sql: string; params: unknown[] }[] = [];
    await runCleanup(drizzle(h.d1, { schema, logger: { logQuery: (sql, params) => void queries.push({ sql, params }) } }), h.state.now);
    expect(queries.length).toBeLessThan(50);
    for (const [table, index] of [
      ['delete from "quiz_sessions"', "quiz_sessions_expiry_idx"],
      ['delete from "quiz_sessions" where rowid IN (SELECT rowid FROM "quiz_sessions" WHERE ("quiz_sessions"."is_preview" = 0', "quiz_sessions_retention_idx"],
      ['update "quiz_sessions" set "status"', "quiz_sessions_deadline_idx"],
      ['update "quiz_sessions" set "questions_snapshot_json"', "quiz_sessions_details_idx"],
      ['delete from "pack_confirmations"', "pack_confirmations_created_idx"],
    ] as const) {
      const { sql, params } = queries.find((q) => q.sql.startsWith(table))!;
      const { results } = await h.d1.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>();
      const plan = results.map((r) => r.detail).join("\n");
      expect(plan).toContain(index);
      expect(plan).not.toMatch(/SCAN|TEMP B-TREE/);
    }
  });

  it("can overlap with another run", async () => {
    await fill(500, { preview: true, at: h.state.now.getTime() });
    h.advance(DAY);
    await Promise.all([runCleanup(h.db, h.state.now), runCleanup(h.db, h.state.now)]);
    const totals = log.mock.calls.map(([line]) => JSON.parse(line).expiredSessions);
    expect(totals[0] + totals[1]).toBe(500);
    expect(await count("quiz_sessions")).toBe(0);
  });
});

describe("the log of a run", () => {
  it("contains only counts", async () => {
    await h.finish(await h.start(), false);
    h.advance(DAY * 7);
    expect(await clean()).toEqual({ message: "Scheduled cleanup", ...nothing, clearedDetails: 1 });
  });

  it("reports a failure without stopping the rest, and the next run picks it up", async () => {
    await h.finish(await h.start(), false);
    await h.start({ user: OTHER_USER });
    h.advance(DAY * 7);
    const DB = {
      prepare: (sql: string) => {
        if (sql.startsWith('delete from "quiz_sessions"') && sql.includes("started_at")) throw new Error("D1 is down");
        return h.d1.prepare(sql);
      },
    } as unknown as D1Database;
    await expect(clean({ ...h.env, DB })).rejects.toThrow("Scheduled cleanup failed: expiredSessions");
    expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ expiredSessions: 0, clearedDetails: 1, failed: ["expiredSessions"] });
    const logged = JSON.stringify([log.mock.calls, errorLog.mock.calls]);
    expect(logged).toContain("D1 is down");
    for (const secret of [USER, OTHER_USER, GUILD, "prompt 1", "because 1"]) expect(logged).not.toContain(secret);

    expect(await clean()).toMatchObject({ ...nothing, expiredSessions: 1 });
  });
});

it("still serves HTTP requests from the same worker", async () => {
  const ctx = {} as ExecutionContext;
  expect(await (await worker.fetch(new Request("https://bot.example/"), h.env, ctx)).text()).toBe("Quiz Gate Bot");
  const unsigned = await worker.fetch(new Request("https://bot.example/interactions", { method: "POST", body: "{}" }), h.env, ctx);
  expect(unsigned.status).toBe(401);
});
