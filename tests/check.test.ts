import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/client";
import { updateGate } from "../src/services/gates";
import { changeAnswer, giveUp, submitAnswer, submitQuiz } from "../src/services/sessions";
import { createHarness, defaultRespond, GUILD, MANAGE_GUILD, OTHER_GUILD, question, ROLE, rules, USER, type Harness } from "./helpers";

let h: Harness;
const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
vi.spyOn(console, "log").mockImplementation(() => {});
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.dispose());

const LIMIT = 300;
const RESULTS = "500000000000000002";
const OTHER_USER = "200000000000000002";
const REQUIRED = "300000000000000005";
const MANAGER = { permissions: MANAGE_GUILD };
const change = (changes: Parameters<Harness["createGate"]>[0] = {}) => h.createGate({ rules: rules("builtin:math=3"), ...changes });

beforeEach(async () => {
  await h.reset();
  await h.seed([question("1"), question("2"), question("3", "math", { type: "multiple", answers: ["a", "b"] })]);
  await change({ timeLimitSeconds: LIMIT, showExplanations: true, shuffleQuestions: false, shuffleChoices: false });
  await h.d1.prepare("INSERT INTO guild_settings (guild_id, attempt_log_channel_id, updated_at) VALUES (?, ?, 0)").bind(GUILD, RESULTS).run();
  errorLog.mockClear();
});

const text = (message: any): string => JSON.stringify(message.data);
const components = (message: any): any[] => (message.data.components ?? []).flatMap((r: any) => r.components);
const idOf = (message: any, label: string): string => components(message).find((c) => c.label === label)?.custom_id;
const session = async () => (await h.d1.prepare("SELECT * FROM quiz_sessions ORDER BY rowid DESC").first<Record<string, any>>())!;
const answers = async () => JSON.parse((await session()).answers_json);
const results = () => h.state.requests.filter((r) => r.method === "POST" && r.url.endsWith(`/channels/${RESULTS}/messages`));
/** 全問に答えて、提出前の画面を表示する */
const toCheck = async (correct = true, start: () => Promise<any> = () => h.start(), who = {}) => {
  let message = await start();
  while (!idOf(message, "Submit answers")) message = await h.answer(message, correct, who);
  return message;
};
/** 提出前の画面のメニューから、変更する問題（0始まり）を選ぶ */
const edit = (check: any, index: number, who = {}) => h.click(components(check)[0].custom_id, who, [String(index)]);
const LEAKS = /because|Correct answer|Score|✅|❌|Passed|explanation/;
const OUTDATED = "nothing was changed or submitted";
const participant = { guildId: GUILD, userId: USER, roles: [] as string[] };

describe("checking answers before submitting", () => {
  it("lists every answer after the last question, without deciding or revealing anything", async () => {
    const check = await toCheck(false);
    expect(check.type).toBe(7);
    expect(check.data.embeds[0].title).toBe("Check your answers: Gate");
    for (const part of ["prompt 1", "prompt 2", "prompt 3", "not submitted yet", "▰▰▰ 3 of 3 answered", "Time runs out"]) {
      expect(text(check)).toContain(part);
    }
    expect(check.data.embeds[0].description.match(/Your answer:\*\* \w+/g)).toEqual(["Your answer:** B", "Your answer:** B", "Your answer:** C"]);
    expect(components(check)[0].options.map((o: any) => o.description)).toEqual(["Your answer: B", "Your answer: B", "Your answer: C"]);
    expect(text(check)).not.toMatch(LEAKS);
    expect(await session()).toMatchObject({ status: "in_progress", current_index: 3, finished_at: null, role_id: null });
    expect(h.state.requests).toEqual([]);
  });

  it("changes a single and a multiple answer, showing the current one, and grades only on submission", async () => {
    let check = await toCheck(false);
    const single = await edit(check, 0);
    expect(text(single)).toContain("Question 1 / 3");
    expect(single.data.embeds[1]).toMatchObject({ title: "Your current answer", description: "B" });
    expect(components(single).slice(0, 3).map((c) => [c.label, c.style])).toEqual([["A", 2], ["B", 1], ["C", 2]]);
    expect(text(single)).not.toMatch(LEAKS);
    check = await h.click(idOf(single, "A"));
    expect(text(check)).not.toMatch(LEAKS);
    expect(await answers()).toEqual([["a"], ["b"], ["c"]]);

    check = await h.click(idOf(await edit(check, 1), "A"));
    const multiple = await edit(check, 2);
    const menu = components(multiple)[0];
    expect(menu).toMatchObject({ min_values: 1, max_values: 3 });
    expect(menu.options.map((o: any) => !!o.default)).toEqual([false, false, true]);
    check = await h.click(menu.custom_id, {}, ["1", "0"]);
    expect(text(check)).toContain("A / B");
    expect(await session()).toMatchObject({ status: "in_progress", current_index: 3, answers_revision: 3 });
    expect(h.grants()).toHaveLength(0);
    expect(results()).toHaveLength(0);

    const passed = await h.submitQuiz(check);
    expect(passed.type).toBe(6);
    expect(text(passed)).toContain("Score: **3 / 3**");
    expect(text(passed)).toContain("Answers and explanations");
    expect(h.grants()).toHaveLength(1);
    expect(results()).toHaveLength(1);
  });

  it("goes back without changing anything", async () => {
    const check = await toCheck();
    const back = await h.click(idOf(await edit(check, 1), "Back without changing"));
    expect(back.data).toEqual(check.data);
    // 同じ回答を選び直しても、変更にはならない
    expect((await h.click(idOf(await edit(check, 1), "A"))).data).toEqual(check.data);
    expect(await session()).toMatchObject({ answers_revision: 0 });
  });

  it("rejects made-up answers, questions and buttons", async () => {
    const check = await toCheck();
    const { id } = await session();
    for (const suffix of ["change:ID:0:0:9", "change:ID:0:0", "change:ID:9:0:0", "change:ID:x:0:0", "change:ID:-1:0:0", "change:ID:2:0:x"]) {
      expect(text(await h.click(`quiz:${suffix.replace("ID", id)}`))).toContain("not valid");
    }
    expect(text(await h.click(`quiz:change-sel:${id}:0:0`, {}, ["0", "1"]))).toContain("not valid");
    for (const suffix of ["ans:ID:3:0", "submit:ID", "submit:ID:x", "submit:ID:1", "check:ID:-5", "check:ID:99", "check:ID:x", "review:ID:1"]) {
      expect(text(await h.click(`quiz:${suffix.replace("ID", id)}`))).toContain("Check your answers");
    }
    for (const value of ["9", "x", "-1", "0.5"]) {
      expect(text(await h.click(components(check)[0].custom_id, {}, [value]))).toContain("Check your answers");
    }
    expect(await session()).toMatchObject({ status: "in_progress", answers_revision: 0 });
    expect(errorLog).not.toHaveBeenCalled();
  });

  it("cannot be skipped while questions are unanswered", async () => {
    const message = await h.start();
    const { id } = await session();
    for (const suffix of [`submit:${id}:0`, `change:${id}:0:0:0`, `check:${id}:0`]) {
      expect(text(await h.click(`quiz:${suffix}`))).toContain("Question 1 / 3");
    }
    expect((await h.click(`quiz:edit:${id}`, {}, ["0"])).data.embeds).toEqual(message.data.embeds);
    expect(await session()).toMatchObject({ status: "in_progress", current_index: 0, answers_json: "[]" });
  });

  it("can be resumed from the panel, with the changes kept", async () => {
    const check = await h.click(idOf(await edit(await toCheck(), 0), "C"));
    const resumed = await h.start();
    expect(resumed.data.content).toBe("Picking up where you left off.");
    expect(resumed.data.embeds).toEqual(check.data.embeds);
    expect(text(await h.admin(`admin:member:${await h.gateId()}:${USER}:0`))).toContain("3 of 3 questions answered (not submitted yet)");
    expect(text(await h.submitQuiz(resumed))).toContain("2 / 3");
  });
});

describe("repeated, parallel and old actions", () => {
  it("do not submit when the last answer is pressed repeatedly", async () => {
    const last = await h.answer(await h.answer(await h.start(), true), true);
    for (const reply of await Promise.all([h.answer(last, true), h.answer(last, true), h.answer(last, false)])) {
      expect(text(reply)).toContain("Check your answers");
    }
    const kept = await answers();
    expect(text(await h.answer(last, false))).toContain("Check your answers");
    expect(await answers()).toEqual(kept);
    expect(await session()).toMatchObject({ status: "in_progress", current_index: 3 });
  });

  it("do not submit answers that differ from the ones shown, even if they were changed back", async () => {
    const old = await toCheck();
    const changed = await h.click(idOf(await edit(old, 0), "B"));
    const refused = await h.submitQuiz(old);
    expect(refused.data.content).toContain(OUTDATED);
    await h.click(idOf(await edit(changed, 0), "A"));
    const latest = await h.submitQuiz(old);
    expect(latest.data.content).toContain(OUTDATED);
    expect(await session()).toMatchObject({ status: "in_progress", answers_revision: 2 });
    expect(h.grants()).toHaveLength(0);
    // 表示し直した画面からは、そのまま提出できる
    expect(text(await h.submitQuiz(latest))).toContain("🎉 Passed");
  });

  it("do not overwrite a newer change", async () => {
    const check = await toCheck();
    const [one, two] = [await edit(check, 0), await edit(check, 1)];
    await h.click(idOf(one, "B"));
    expect((await h.click(idOf(two, "C"))).data.content).toContain(OUTDATED);
    expect((await h.click(idOf(one, "C"))).data.content).toContain(OUTDATED);
    // 連打で同じ回答が届いただけなら、警告しない
    expect((await h.click(idOf(one, "B"))).data.content).toBe("");
    expect(await answers()).toEqual([["b"], ["a"], ["a", "b"]]);
  });

  it("have one outcome when pressed at the same time", async () => {
    const check = await toCheck();
    const screen = await edit(check, 0);
    await Promise.all([h.click(idOf(screen, "B")), h.click(idOf(screen, "C")), h.click(idOf(await edit(check, 1), "B"))]);
    expect(await session()).toMatchObject({ status: "in_progress", answers_revision: 1 });

    const latest = await h.start();
    const next = await edit(latest, 0);
    const label = (await answers())[0][0] === "a" ? "B" : "A";
    await Promise.all([h.submitQuiz(latest), h.submitQuiz(latest), h.click(idOf(next, label))]);
    const { status, answers_revision: revision } = await session();
    expect(revision).toBe(status === "in_progress" ? 2 : 1);
    expect(results()).toHaveLength(status === "in_progress" ? 0 : 1);
  });

  it("grant and log once when submitted repeatedly, and show the result afterwards", async () => {
    const check = await toCheck();
    const screen = await edit(check, 0);
    await Promise.all([h.submitQuiz(check), h.submitQuiz(check), h.submitQuiz(check)]);
    expect(h.grants()).toHaveLength(1);
    expect(results()).toHaveLength(1);
    const saved = await session();
    expect(saved).toMatchObject({ status: "passed", grant_status: "granted" });
    const who = { roles: [ROLE] };
    for (const reply of [
      await h.submitQuiz(check, who),
      await h.click(idOf(screen, "B"), who),
      await h.click(idOf(screen, "Back without changing"), who),
      await edit(check, 0, who),
    ]) {
      expect(text(reply)).toContain("🎉 Passed");
      expect(reply.data.content).toBe("");
    }
    expect(await session()).toEqual(saved);
    expect(h.grants()).toHaveLength(1);
  });

  it("from another person, server or an old version of the gate do nothing", async () => {
    const check = await toCheck();
    const screen = await edit(check, 0);
    const press = (who: object) => [h.submitQuiz(check, who), h.click(idOf(screen, "B"), who), edit(check, 0, who), h.click(idOf(screen, "Back without changing"), who)];
    const refused = async (who: object) => {
      for (const reply of await Promise.all(press(who))) {
        expect(text(reply)).toContain("attempt has ended");
        expect(text(reply)).not.toContain("prompt");
      }
    };
    const before = await session();
    await refused({ user: OTHER_USER });
    await refused({ guild: OTHER_GUILD });
    await change({ title: "Changed" });
    await refused({});
    expect(await session()).toEqual(before);
    expect(h.grants()).toHaveLength(0);
  });

  it("are refused when the gate or the answers change between the check and the write", async () => {
    await toCheck();
    const gate = (await h.db.query.gates.findFirst())!;
    const { id } = await session();
    /** 書き込む SQL の直前に、別の操作を割り込ませる */
    const interrupted = (action: () => Promise<unknown>) => {
      let done = false;
      const d1 = new Proxy(h.d1, {
        get(target, key) {
          if (key !== "prepare") return Reflect.get(target, key).bind(target);
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.startsWith('update "quiz_sessions"')) return statement;
            return {
              bind: (...params: unknown[]) => ({
                raw: async () => {
                  if (!done) await action();
                  done = true;
                  return statement.bind(...params).raw();
                },
              }),
            };
          };
        },
      });
      return { db: createDb(d1), now: () => h.state.now, rng: Math.random };
    };
    const direct = { db: h.db, now: () => h.state.now, rng: Math.random };
    const put = (answersRevision: number, choice: number) => ({ sessionId: id, questionIndex: 0, answersRevision, choiceIndexes: [choice] });

    const submitted = await submitQuiz(interrupted(() => changeAnswer(direct, participant, put(0, 1))), participant, { sessionId: id, answersRevision: 0 });
    expect(submitted).toMatchObject({ outdated: true, justFinished: false, session: { status: "in_progress", answersRevision: 1 } });
    const changed = await changeAnswer(interrupted(() => changeAnswer(direct, participant, put(1, 2))), participant, put(1, 0));
    expect(changed).toMatchObject({ outdated: true, session: { answersRevision: 2 } });
    expect((await answers())[0]).toEqual(["c"]);
    const edited = interrupted(() => updateGate(h.db, gate, { requiredRoleId: REQUIRED }, h.state.now));
    expect(await submitQuiz(edited, participant, { sessionId: id, answersRevision: 2 })).toBeUndefined();
    expect(await session()).toMatchObject({ status: "in_progress", grant_status: null });
  });
});

describe("the usual rules while checking", () => {
  it("count running out of time as not passed, whatever is pressed", async () => {
    const check = await toCheck();
    const screen = await edit(check, 0);
    h.advance(LIMIT);
    for (const reply of await Promise.all([h.submitQuiz(check), h.click(idOf(screen, "B")), edit(check, 1), h.submitQuiz(check)])) {
      expect(text(reply)).toContain("**Time ran out** before you submitted your answers");
      expect(text(reply)).toContain("Score: **3 / 3** (3 answered)");
    }
    expect(await session()).toMatchObject({ status: "failed", end_reason: "timed_out", answers_revision: 0, grant_status: null });
    expect(h.grants()).toHaveLength(0);
    expect(results()).toHaveLength(1);
  });

  it("detect the deadline between the check and the write, and settle attempts nobody submits", async () => {
    await toCheck();
    const { id, expires_at } = await session();
    const input = { sessionId: id, questionIndex: 0, answersRevision: 0, choiceIndexes: [1] };
    for (const run of [changeAnswer, submitQuiz, giveUp] as const) {
      await h.d1.prepare("UPDATE quiz_sessions SET status = 'in_progress', end_reason = NULL, finished_at = NULL").run();
      const times = [expires_at - 1, expires_at];
      const ctx = { db: h.db, now: () => new Date(times.shift() ?? expires_at), rng: Math.random };
      const result = await run(ctx, participant, { ...input, questionIndex: run === giveUp ? 3 : 0 });
      expect(result).toMatchObject({ justFinished: false, session: { status: "failed", endReason: "timed_out", answersRevision: 0 } });
      expect(result).not.toMatchObject({ outdated: true });
    }
    await h.d1.prepare("UPDATE quiz_sessions SET status = 'in_progress', end_reason = NULL, finished_at = NULL").run();
    h.advance(LIMIT);
    await h.scheduled();
    expect(await session()).toMatchObject({ status: "failed", end_reason: "timed_out" });
  });

  it("allow giving up, but not from a confirmation older than the latest change", async () => {
    const check = await toCheck();
    const confirm = await h.click(idOf(check, "Give up"));
    expect((await h.click(idOf(confirm, "Keep going"))).data).toEqual(check.data);
    const changed = await h.click(idOf(await edit(check, 0), "B"));
    expect((await h.click(idOf(confirm, "Give up"))).data.content).toContain(OUTDATED);
    expect(await session()).toMatchObject({ status: "in_progress" });
    const gaveUp = await h.click(idOf(await h.click(idOf(changed, "Give up")), "Give up"));
    expect(text(gaveUp)).toContain("**You gave up** before you submitted your answers");
    expect(await session()).toMatchObject({ status: "failed", end_reason: "gave_up" });
    expect(results()).toHaveLength(1);
  });

  it("require the role for changing and submitting", async () => {
    await change({ requiredRoleId: REQUIRED });
    const has = { roles: [REQUIRED] };
    const check = await toCheck(true, () => h.start(has), has);
    const screen = await edit(check, 0, has);
    expect(text(await h.click(idOf(screen, "B")))).toContain("Your change was not saved");
    expect(text(await h.submitQuiz(check))).toContain("Your answers were not submitted");
    expect(await session()).toMatchObject({ status: "in_progress", answers_revision: 0 });
    expect(text(await h.submitQuiz(check, has))).toContain("You have been given");
  });

  it("allow finishing while the gate is paused", async () => {
    const check = await toCheck();
    await h.admin(`admin:pause:${await h.gateId()}`);
    expect(text(await h.start())).toContain("Check your answers");
    expect(text(await h.submitQuiz(await h.click(idOf(await edit(check, 0), "B"))))).toContain("2 / 3");
  });
});

describe("previews and for-fun quizzes", () => {
  it.each<[string, { permissions?: string; roles?: string[] }, () => Promise<any>]>([
    ["Preview", MANAGER, async () => h.admin(`admin:preview:${await h.gateId()}`)],
    ["For fun", { roles: [ROLE] }, () => h.start({ roles: [ROLE] })],
  ])("can be checked and changed too: %s", async (label, who, start) => {
    const check = await toCheck(false, start, who);
    expect(check.data.embeds[0].footer.text).toContain(label);
    expect(text(check)).not.toMatch(LEAKS);
    const changed = await h.click(idOf(await edit(check, 0, who), "A"), who);
    expect((await h.submitQuiz(check, who)).data.content).toContain(OUTDATED);
    const result = text(await h.submitQuiz(changed, who));
    expect(result).toContain("1 / 3");
    expect(result).toContain("because 1");
    expect(h.grants()).toHaveLength(0);
    expect(results()).toHaveLength(0);
  });

  it("stop working for a manager who lost permission", async () => {
    const check = await toCheck(true, async () => h.admin(`admin:preview:${await h.gateId()}`), MANAGER);
    const screen = await edit(check, 0, MANAGER);
    const before = await session();
    const refused = async (who: object, reason: string) => {
      for (const act of [() => h.submitQuiz(check, who), () => h.click(idOf(screen, "B"), who), () => edit(check, 0, who), () => h.click(idOf(screen, "Back without changing"), who)]) {
        const reply = text(await act());
        expect(reply).toContain(reason);
        expect(reply).not.toMatch(/prompt|because \d|Score/);
      }
      expect(await session()).toEqual(before);
    };
    await refused({}, "Manage Server");
    h.state.respond = (url) => (/\/roles\/\d+$/.test(url) ? Response.json({ id: ROLE, permissions: "8" }) : defaultRespond(url));
    await refused(MANAGER, "You cannot manage this gate");
  });
});

describe("the check screens", () => {
  /** Discord の上限と、見えている問題の番号を確かめる */
  const inspect = (message: any): number[] => {
    const total = message.data.embeds.reduce((n: number, e: any) => n + (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(6000);
    for (const embed of message.data.embeds) {
      expect(embed.title.length).toBeLessThanOrEqual(256);
      expect(embed.description.length).toBeLessThanOrEqual(4096);
    }
    expect(message.data.components.length).toBeLessThanOrEqual(5);
    const ids = components(message).map((c) => c.custom_id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of components(message)) {
      expect(c.custom_id.length).toBeLessThanOrEqual(100);
      expect(c.label?.length ?? 0).toBeLessThanOrEqual(80);
      expect(c.placeholder?.length ?? 0).toBeLessThanOrEqual(150);
      expect(c.options?.length ?? 1).toBeLessThanOrEqual(25);
      for (const o of c.options ?? []) {
        expect(o.label.length).toBeLessThanOrEqual(100);
        expect(o.description?.length ?? 0).toBeLessThanOrEqual(100);
      }
    }
    return (components(message)[0].options ?? []).map((o: any) => Number(o.value));
  };

  it.each([
    ["short questions", { prompt: "p" }, 2, "x", 5],
    ["long questions", { prompt: "`*p ".repeat(375) }, 5, "x", undefined],
    ["the longest multiple-choice answers", { prompt: "p".repeat(1500), type: "multiple" }, 25, "x", 50],
    ["answers full of Markdown", { prompt: "```\n".repeat(300), type: "multiple" }, 25, "*", 50],
  ] as const)("fit 50 questions within Discord's limits: %s", async (_, extra, n, fill, pages) => {
    const choices = Array.from({ length: n }, (_, i) => ({ id: `c${i}`, label: String(i).padEnd(100, fill) }));
    await h.reset();
    await h.seed(Array.from({ length: 50 }, (_, i) => question(`${i}`, "math", { ...extra, choices, answers: ["c0"] })));
    await h.createGate({ title: "t".repeat(100), rules: rules("builtin:math=50"), timeLimitSeconds: 3600, shuffleChoices: false });
    await h.start();
    const { id } = await session();
    const all = choices.map((c) => c.id);
    await h.d1
      .prepare("UPDATE quiz_sessions SET current_index = 50, answers_json = ?")
      .bind(JSON.stringify(Array(50).fill("type" in extra ? all : ["c1"])))
      .run();

    let message = await h.click(`quiz:check:${id}:0`);
    const seen: number[] = [];
    for (let count = 1; ; count++) {
      const indexes = inspect(message);
      seen.push(...indexes);
      if (n === 25) for (const { label } of choices) expect(message.data.embeds[0].description).toContain(label);
      const screen = await edit(message, indexes.at(-1)!);
      inspect(screen);
      expect(components(screen)[0].options?.filter((o: any) => o.default) ?? [1]).toHaveLength(n === 25 ? 25 : 1);
      // 戻ったときは、選んだ問題のあるページを表示する
      expect((await h.click(idOf(screen, "Back without changing"))).data).toEqual(message.data);
      const next = components(message).find((c) => c.label === "Next");
      if (next.disabled) {
        if (pages) expect(count).toBe(pages);
        break;
      }
      message = await h.click(next.custom_id);
    }
    expect(seen).toEqual(Array.from({ length: 50 }, (_, i) => i));

    const last = await edit(message, 49);
    const target = components(last)[0];
    const saved = target.type === 3 ? await h.click(target.custom_id, {}, ["0"]) : await h.click(target.custom_id);
    expect(inspect(saved)).toContain(49);
    expect((await answers())[49]).toEqual(["c0"]);
  });

  it("do not let Markdown in a shortened question or an answer spill over", async () => {
    await h.reset();
    const choices = [{ id: "a", label: "||x||" }, { id: "b", label: "y" }];
    await h.seed([question("1", "math", { prompt: "```js\ncode\n```", choices }), question("2", "math", { prompt: "What is `2x`?", choices })]);
    await h.createGate({ shuffleQuestions: false });
    const { description } = (await toCheck()).data.embeds[0];
    expect(description).toContain("\\`\\`\\`js code \\`\\`\\`");
    expect(description).toContain("What is `2x`?");
    expect(description).toContain("\\|\\|x\\|\\|");
  });

  it("keep the page of explanations separate from the page of answers", async () => {
    const check = await toCheck();
    const { id } = await session();
    await h.submitQuiz(check);
    for (const action of ["check:ID:5", "review:ID:0"]) {
      const reply = text(await h.click(`quiz:${action.replace("ID", id)}`));
      expect(reply).toContain("Answers and explanations");
      expect(reply).not.toContain("Check your answers");
    }
  });

  it("answering directly at the end does not record more answers than questions", async () => {
    await toCheck();
    const { id } = await session();
    const ctx = { db: h.db, now: () => h.state.now, rng: Math.random };
    const result = await submitAnswer(ctx, participant, { sessionId: id, questionIndex: 3, choiceIndexes: [0] });
    expect(result).toMatchObject({ justFinished: false, session: { status: "in_progress", currentIndex: 3 } });
    expect(await answers()).toHaveLength(3);
  });
});
