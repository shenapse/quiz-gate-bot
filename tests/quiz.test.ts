import { describe, expect, it } from "vitest";
import { descendantRange, matchesCategory, normalizeCategory } from "../src/quiz/category";
import { categoryKey, withRule } from "../src/quiz/rules";
import { arrangeQuestions, drawQuestionIds, InsufficientQuestionsError, shuffle, type Candidate } from "../src/quiz/sampling";
import { isCorrect, isPassed, isPassUnreachable, scoreAnswers } from "../src/quiz/scoring";
import type { QuestionSnapshot } from "../src/quiz/types";
import { rules as parseRules } from "./helpers";

describe("categories", () => {
  it("normalizes paths", () => {
    expect(normalizeCategory(" /Math// Linear  Algebra/ ")).toBe("math/linear-algebra");
    expect(normalizeCategory("Ｍａｔｈ／代数")).toBe("math/代数");
  });

  it("matches itself and descendants only", () => {
    expect(matchesCategory("math/algebra", "math/algebra")).toBe(true);
    expect(matchesCategory("math/algebra/linear", "math/algebra")).toBe(true);
    expect(matchesCategory("math/algebraic", "math/algebra")).toBe(false);
    expect(matchesCategory("math", "math/algebra")).toBe(false);
  });

  it("has a range equivalent to the prefix match", () => {
    const { from, to } = descendantRange("math");
    const inRange = (c: string) => c >= from && c < to;
    expect(["math/a", "math/代数/x"].every(inRange)).toBe(true);
    expect(["math", "math-x", "math0", "maths/a"].some(inRange)).toBe(false);
  });
});

describe("rules", () => {
  const math = { source: "builtin", category: "math" } as const;

  it("adds, replaces in place and removes", () => {
    const both = withRule(withRule([], math, 5), { source: "guild", category: "math" }, 3);
    expect(both).toEqual(parseRules("builtin:math=5, guild:math=3"));
    expect(withRule(both, math, 1)).toEqual(parseRules("builtin:math=1, guild:math=3"));
    expect(withRule(both, math, 0)).toEqual(parseRules("guild:math=3"));
  });

  it("limits the total and the number of categories", () => {
    expect(withRule([], math, 50)).toHaveLength(1);
    expect(() => withRule([], math, 51)).toThrow("cannot exceed 50");
    const full = Array.from({ length: 20 }, (_, i) => ({ source: "builtin" as const, category: `c${i}`, count: 1 }));
    expect(() => withRule(full, math, 1)).toThrow("at most 20");
  });

  it("identifies categories by source and name", async () => {
    const key = await categoryKey(math);
    expect(key).toMatch(/^[0-9a-f]{24}$/);
    expect(await categoryKey({ ...math, source: "guild" })).not.toBe(key);
  });
});

describe("drawQuestionIds", () => {
  const candidates: Candidate[] = [
    { id: "a1", source: "builtin", category: "math/algebra" },
    { id: "a2", source: "builtin", category: "math/algebra/linear" },
    { id: "g1", source: "builtin", category: "math/geometry" },
    { id: "x1", source: "guild", category: "math/algebra" },
  ];

  it("never repeats a question and always satisfies feasible overlapping rules", () => {
    const rules = parseRules("builtin:math=1, builtin:math/algebra=2");
    for (let i = 0; i < 50; i++) {
      const ids = drawQuestionIds(candidates, rules);
      expect(ids[0]).toBe("g1");
      expect([...ids].sort()).toEqual(["a1", "a2", "g1"]);
    }
  });

  it("does not mix sources", () => {
    expect(drawQuestionIds(candidates, parseRules("guild:math=1"))).toEqual(["x1"]);
  });

  it("reports the rule that cannot be satisfied", () => {
    expect(() => drawQuestionIds(candidates, parseRules("builtin:math=2, builtin:math/algebra=2"))).toThrow(
      InsufficientQuestionsError,
    );
    expect(() => drawQuestionIds(candidates, parseRules("guild:math=2"))).toThrow("needs 2, but only 1 are available");
  });
});

const snapshot = (questionId: string, answers: string[]): QuestionSnapshot => ({
  questionId,
  category: "math",
  type: answers.length > 1 ? "multiple" : "single",
  prompt: "",
  choices: ["a", "b", "c"].map((id) => ({ id, label: id })),
  answers,
  explanation: null,
  difficulty: null,
});

describe("shuffling", () => {
  const questions = [snapshot("1", ["a"]), snapshot("2", ["b"]), snapshot("3", ["c"])];
  const ids = (qs: QuestionSnapshot[]) => qs.map((q) => q.questionId);
  const zero = () => 0;

  it("keeps every element and does not mutate the input", () => {
    const input = [1, 2, 3, 4, 5];
    expect(shuffle(input, zero)).toEqual([2, 3, 4, 5, 1]);
    expect(input).toEqual([1, 2, 3, 4, 5]);
  });

  it("applies each option independently", () => {
    const onlyQuestions = arrangeQuestions(questions, { shuffleQuestions: true, shuffleChoices: false }, zero);
    expect(ids(onlyQuestions)).toEqual(["2", "3", "1"]);
    expect(onlyQuestions[0]!.choices.map((c) => c.id)).toEqual(["a", "b", "c"]);

    const onlyChoices = arrangeQuestions(questions, { shuffleQuestions: false, shuffleChoices: true }, zero);
    expect(ids(onlyChoices)).toEqual(["1", "2", "3"]);
    expect(onlyChoices[0]!.choices.map((c) => c.id)).toEqual(["b", "c", "a"]);
  });
});

describe("scoring", () => {
  it("requires an exact match regardless of order", () => {
    expect(isCorrect({ answers: ["a"] }, ["a"])).toBe(true);
    expect(isCorrect({ answers: ["a"] }, ["b"])).toBe(false);
    expect(isCorrect({ answers: ["a", "b"] }, ["b", "a"])).toBe(true);
    expect(isCorrect({ answers: ["a", "b"] }, ["a"])).toBe(false);
    expect(isCorrect({ answers: ["a", "b"] }, ["a", "b", "c"])).toBe(false);
    expect(isCorrect({ answers: ["a", "b"] }, ["a", "a"])).toBe(false);
  });

  it("counts unanswered questions as wrong", () => {
    expect(scoreAnswers([snapshot("1", ["a"]), snapshot("2", ["a", "b"])], [["a"]])).toBe(1);
  });

  it("applies pass criteria", () => {
    const all = { passType: "all", passThreshold: 50 } as const;
    expect(isPassed(3, 3, all)).toBe(true);
    expect(isPassed(2, 3, all)).toBe(false);
    const pct = (passThreshold: number) => ({ passType: "percentage", passThreshold }) as const;
    expect(isPassed(4, 5, pct(80))).toBe(true);
    expect(isPassed(3, 5, pct(80))).toBe(false);
    // 2/3 = 66.67%
    expect(isPassed(2, 3, pct(66))).toBe(true);
    expect(isPassed(2, 3, pct(67))).toBe(false);
    expect(isPassed(0, 0, pct(1))).toBe(false);
    const count = (passThreshold: number) => ({ passType: "count", passThreshold }) as const;
    expect(isPassed(3, 5, count(3))).toBe(true);
    expect(isPassed(5, 5, count(3))).toBe(true);
    expect(isPassed(2, 5, count(3))).toBe(false);
    expect(isPassed(2, 2, count(3))).toBe(false);
    expect(isPassed(0, 0, count(1))).toBe(false);
  });

  it("finds pass criteria that even a perfect score cannot meet", () => {
    const count = { passType: "count", passThreshold: 3 } as const;
    expect(isPassUnreachable(2, count)).toBe(true);
    expect(isPassUnreachable(3, count)).toBe(false);
    // 下書き
    expect(isPassUnreachable(0, count)).toBe(false);
    expect(isPassUnreachable(1, { passType: "percentage", passThreshold: 100 })).toBe(false);
    expect(isPassUnreachable(1, { passType: "all", passThreshold: 100 })).toBe(false);
  });
});
