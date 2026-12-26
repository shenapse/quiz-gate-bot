import { describe, expect, it } from "vitest";
import { detectFormat, parseQuizPack } from "../src/quiz/format";
import { question } from "./helpers";

const parse = (questions: unknown[], extra: object = {}) =>
  parseQuizPack(JSON.stringify({ slug: "p", name: "P", questions, ...extra }), "json");

describe("parseQuizPack", () => {
  const yaml = `
slug: Sample
name: サンプル
difficulty: beginner
questions:
  - key: q1
    category: " Math / Linear Algebra "
    type: multiple
    prompt: pick
    choices:
      - { id: 1, label: 1.50 }
      - { id: 2, label: two }
    answers: [1, 2]
    difficulty: expert
`;

  it("parses YAML, normalizes categories and preserves how numbers were written", () => {
    expect(parseQuizPack(yaml, "yaml")).toEqual({
      slug: "sample",
      name: "サンプル",
      description: null,
      difficulty: "beginner",
      questions: [
        {
          key: "q1",
          category: "math/linear-algebra",
          type: "multiple",
          prompt: "pick",
          choices: [
            { id: "1", label: "1.50" },
            { id: "2", label: "two" },
          ],
          answers: ["1", "2"],
          explanation: null,
          difficulty: "expert",
          enabled: true,
        },
      ],
    });
  });

  it("gives the same result for equivalent JSON", () => {
    const json = JSON.stringify({
      slug: "sample",
      name: "サンプル",
      difficulty: "beginner",
      questions: [
        {
          key: "q1",
          category: "math/linear-algebra",
          type: "multiple",
          prompt: "pick",
          choices: [
            { id: 1, label: "1.50" },
            { id: 2, label: "two" },
          ],
          answers: [1, 2],
          difficulty: "expert",
        },
      ],
    });
    expect(parseQuizPack(json, "json")).toEqual(parseQuizPack(yaml, "yaml"));
  });

  it("accepts omitted difficulty and disabled questions", () => {
    const pack = parse([question("q", "math", { enabled: false })]);
    expect(pack.difficulty).toBeNull();
    expect(pack.questions[0]).toMatchObject({ difficulty: null, enabled: false });
  });

  it.each([
    ["single with two answers", { answers: ["a", "b"] }, "exactly 1"],
    ["unknown answer", { answers: ["z"] }, "does not exist"],
    ["empty answers", { answers: [] }, "At least 1 answer"],
    ["one choice", { choices: [{ id: "a", label: "A" }] }, "At least 2 choices"],
    ["26 choices", { choices: Array.from({ length: 26 }, (_, i) => ({ id: `${i}`, label: "x" })) }, "No more than 25"],
    ["duplicate choice ids", { choices: [{ id: "a", label: "A" }, { id: "a", label: "B" }] }, "Duplicate"],
    ["duplicate answers", { type: "multiple", answers: ["a", "a"] }, "Duplicate"],
    ["empty category", { category: " / " }, "Category is empty"],
    ["category with rule syntax", { category: "math=1" }, "cannot contain"],
    ["unknown field", { anwser: "a" }, "anwser"],
    ["unknown type", { type: "text" }, "type"],
    ["overlong difficulty", { difficulty: "x".repeat(33) }, "32 characters or fewer"],
  ])("rejects %s", (_, extra, message) => {
    expect(() => parse([question("q", "math", extra)])).toThrow(message);
  });

  it("rejects duplicate keys, empty packs, bad slugs and malformed input", () => {
    expect(() => parse([question("q"), question("q")])).toThrow("Duplicate key");
    expect(() => parse([])).toThrow("no questions");
    expect(() => parse([question("q")], { slug: "a b" })).toThrow("slug");
    expect(() => parseQuizPack("{", "json")).toThrow("JSON");
    expect(() => parseQuizPack("a: [", "yaml")).toThrow("YAML");
    expect(() => parseQuizPack("", "yaml")).toThrow("was not saved");
  });

  it("points at the question and field to fix", () => {
    const broken = { ...question("q2"), type: "text", prompt: undefined, extra: 1 };
    expect(() => parse([question("q1"), broken])).toThrow("Question 2 (`q2`), `prompt`: This field is required");
    expect(() => parse([question("q1"), broken])).toThrow("`type`: Must be `single` or `multiple`");
    expect(() => parse([question("q1"), broken])).toThrow("Question 2 (`q2`): Unknown field: `extra`");
  });

  it("detects the format from the extension", () => {
    expect(["a.json", "a.YAML", "a.yml", "a.txt"].map(detectFormat)).toEqual(["json", "yaml", "yaml", null]);
  });
});
