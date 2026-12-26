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
    ["single with two answers", { answers: ["a", "b"] }, "ちょうど1件"],
    ["unknown answer", { answers: ["z"] }, "存在しない"],
    ["empty answers", { answers: [] }, "1件以上"],
    ["one choice", { choices: [{ id: "a", label: "A" }] }, "2件以上"],
    ["26 choices", { choices: Array.from({ length: 26 }, (_, i) => ({ id: `${i}`, label: "x" })) }, "25件以内"],
    ["duplicate choice ids", { choices: [{ id: "a", label: "A" }, { id: "a", label: "B" }] }, "重複"],
    ["duplicate answers", { type: "multiple", answers: ["a", "a"] }, "重複"],
    ["empty category", { category: " / " }, "カテゴリが空"],
    ["category with rule syntax", { category: "math=1" }, "使えません"],
    ["unknown field", { anwser: "a" }, "anwser"],
    ["unknown type", { type: "text" }, "type"],
    ["overlong difficulty", { difficulty: "x".repeat(33) }, "32文字以内"],
  ])("rejects %s", (_, extra, message) => {
    expect(() => parse([question("q", "math", extra)])).toThrow(message);
  });

  it("rejects duplicate keys, empty packs, bad slugs and malformed input", () => {
    expect(() => parse([question("q"), question("q")])).toThrow("key が重複");
    expect(() => parse([])).toThrow("1件もありません");
    expect(() => parse([question("q")], { slug: "a b" })).toThrow("slug");
    expect(() => parseQuizPack("{", "json")).toThrow("JSON");
    expect(() => parseQuizPack("a: [", "yaml")).toThrow("YAML");
    expect(() => parseQuizPack("", "yaml")).toThrow("問題があります");
  });

  it("detects the format from the extension", () => {
    expect(["a.json", "a.YAML", "a.yml", "a.txt"].map(detectFormat)).toEqual(["json", "yaml", "yaml", null]);
  });
});
