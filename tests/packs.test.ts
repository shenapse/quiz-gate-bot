import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildSyncSql, loadPacks } from "../scripts/quiz-files";
import { setupCommand } from "../src/discord/commands";
import { findCandidates, listCategories, listPacks } from "../src/services/packs";
import { createHarness, GUILD, OTHER_GUILD, question, rules as parseRules, type Harness } from "./helpers";

let h: Harness;
beforeAll(async () => void (h = await createHarness()));
afterAll(() => h.dispose());
beforeEach(() => h.reset());

const rows = async (sql: string) => (await h.d1.prepare(sql).all<Record<string, unknown>>()).results;

describe("pack storage", () => {
  it("updates in place, keeping ids and removing questions no longer present", async () => {
    await h.seed([question("q1"), question("q2")]);
    const [before] = await rows("SELECT id FROM questions WHERE question_key = 'q1'");
    await h.seed([question("q1", "math", { prompt: "it's new?" }), question("q3")], { name: "renamed" });

    expect(await rows("SELECT name FROM quiz_packs")).toEqual([{ name: "renamed" }]);
    expect(await rows("SELECT question_key FROM questions ORDER BY question_key")).toEqual([
      { question_key: "q1" },
      { question_key: "q3" },
    ]);
    expect(await rows("SELECT id, prompt FROM questions WHERE question_key = 'q1'")).toEqual([
      { id: before!.id, prompt: "it's new?" },
    ]);
  });

  it("stores packs larger than one SQL chunk", async () => {
    await h.seed(Array.from({ length: 300 }, (_, i) => question(`q${i}`, "math", { explanation: "あ".repeat(400) })));
    expect(await rows("SELECT count(*) AS n FROM questions")).toEqual([{ n: 300 }]);
  });

  it("isolates guild packs that share a slug", async () => {
    await h.seed([question("b")]);
    await h.seed([question("g")], { guildId: GUILD });
    await h.seed([question("o1"), question("o2")], { guildId: OTHER_GUILD });

    expect((await listPacks(h.db, GUILD)).map((p) => [p.source, p.questionCount])).toEqual([
      ["builtin", 1],
      ["guild", 1],
    ]);
    expect(await findCandidates(h.db, GUILD, parseRules("guild:math=1"))).toHaveLength(1);
    expect(await findCandidates(h.db, OTHER_GUILD, parseRules("guild:math=1"))).toHaveLength(2);
  });
});

describe("category queries", () => {
  it("matches hierarchically, treating LIKE wildcards literally", async () => {
    const deep = "math/a_b/とても深い階層のカテゴリ/さらに深い階層のカテゴリ";
    await h.seed([
      question("1", "math/a_b"),
      question("2", `${deep}/x`),
      question("3", "math/axb/c"),
      question("4", "math/a_bc"),
      question("5", "math/a_b", { enabled: false }),
    ]);
    const count = async (rule: string) => (await findCandidates(h.db, GUILD, parseRules(rule))).length;
    expect(await count("builtin:math/a_b=1")).toBe(2);
    expect(await count(`builtin:${deep}=1`)).toBe(1);
    expect(await count("builtin:math=1")).toBe(4);
    expect(await count("builtin:ma%=1")).toBe(0);
  });

  it("orders categories with year bands numerically", async () => {
    await h.seed([question("1", "maths/year-11-12"), question("2", "maths/year-5-6")]);
    expect((await listCategories(h.db, GUILD)).map((c) => c.category)).toEqual([
      "maths",
      "maths/year-5-6",
      "maths/year-11-12",
    ]);
  });

  it("orders school years numerically", async () => {
    await h.seed([question("1", "math", { difficulty: "Year 10" }), question("2", "math", { difficulty: "Year 9" })]);
    expect((await listCategories(h.db, GUILD))[0]!.difficulties).toEqual(["Year 9", "Year 10"]);
  });

  it("rolls counts and difficulty hints up to ancestors", async () => {
    await h.seed([question("1", "math/algebra"), question("2", "math/geometry", { difficulty: "expert" })], {
      difficulty: "beginner",
    });
    await h.seed([question("1", "math")], { guildId: GUILD });
    const summary = async () =>
      (await listCategories(h.db, GUILD)).map((c) => [`${c.source}:${c.category}`, c.questionCount, c.difficulties.sort()]);

    expect(await summary()).toEqual([
      ["builtin:math", 2, ["beginner", "expert"]],
      ["builtin:math/algebra", 1, ["beginner"]],
      ["builtin:math/geometry", 1, ["expert"]],
      ["guild:math", 1, []],
    ]);
  });
});

describe("quiz:sync", () => {
  it("generates idempotent SQL from the built-in packs", async () => {
    const packs = await loadPacks("quizzes/builtin");
    expect(packs.map((p) => p.pack.slug)).toEqual(["common-sense", "discord", "maths", "physics"]);

    const statements = buildSyncSql(packs, { guildId: null }).split(/;\n+/).filter((s) => s.trim());
    const run = () => h.d1.batch(statements.map((sql) => h.d1.prepare(sql)));
    const snapshot = () => rows("SELECT id, question_key, prompt, choices_json, answers_json, enabled FROM questions ORDER BY id");
    await run();
    const first = await snapshot();
    expect(first).toHaveLength(480);
    await run();
    expect(await snapshot()).toEqual(first);
  });

  it("prunes only built-in packs", async () => {
    await h.seed([question("1")], { slug: "stale" });
    await h.seed([question("1")], { slug: "stale", guildId: GUILD });
    const sql = buildSyncSql(await loadPacks("quizzes/builtin"), { guildId: null, prune: true });
    await h.d1.batch(sql.split(/;\n+/).filter((s) => s.trim()).map((s) => h.d1.prepare(s)));
    expect((await listPacks(h.db, GUILD)).map((p) => `${p.source}:${p.slug}`)).toEqual([
      "builtin:common-sense",
      "builtin:discord",
      "builtin:maths",
      "builtin:physics",
      "guild:stale",
    ]);
  });
});

it("registers a single command without options", () => {
  expect(setupCommand.name).toBe("setup");
  expect(setupCommand.options).toBeUndefined();
  expect(setupCommand.default_member_permissions).toBe("32");
});
