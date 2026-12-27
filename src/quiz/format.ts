import { parseDocument, stringify, visit } from "yaml";
import { z } from "zod";
import { UserFacingError } from "../errors";
import { normalizeCategory } from "./category";

export const MAX_FILE_BYTES = 512 * 1024;
const MAX_REPORTED_ISSUES = 10;

/** 数値や真偽値で書かれた選択肢（`label: 42` など）も文字列として受け付ける */
const text = (max: number) =>
  z.preprocess(
    (value) => (typeof value === "number" || typeof value === "boolean" ? String(value) : value),
    z.string().trim().min(1, "Must not be empty").max(max, `Must be ${max} characters or fewer`),
  );

export const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "Use up to 64 lowercase letters, digits, '-' or '_'");

const difficultySchema = text(32);

const categorySchema = text(300).transform((value, ctx) => {
  try {
    return normalizeCategory(value);
  } catch (error) {
    ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid category" });
    return z.NEVER;
  }
});

const duplicates = (values: string[]) => [...new Set(values.filter((v, i) => values.indexOf(v) !== i))];

export const questionSchema = z
  .strictObject({
    key: text(64),
    category: categorySchema,
    type: z.enum(["single", "multiple"]),
    prompt: text(1500),
    // 100 文字は Discord のセレクトメニューのラベル上限
    choices: z
      .array(z.strictObject({ id: text(64), label: text(100) }))
      .min(2, "At least 2 choices are required")
      .max(25, "No more than 25 choices are allowed"),
    answers: z.array(text(64)).min(1, "At least 1 answer is required"),
    explanation: text(1000).nullish().transform((v) => v ?? null),
    difficulty: difficultySchema.nullish().transform((v) => v ?? null),
    enabled: z.boolean().default(true),
  })
  .superRefine((question, ctx) => {
    const ids = question.choices.map((choice) => choice.id);
    for (const id of duplicates(ids)) {
      ctx.addIssue({ code: "custom", path: ["choices"], message: `Duplicate choice id: ${id}` });
    }
    for (const id of duplicates(question.answers)) {
      ctx.addIssue({ code: "custom", path: ["answers"], message: `Duplicate answer: ${id}` });
    }
    for (const id of question.answers.filter((answer) => !ids.includes(answer))) {
      ctx.addIssue({ code: "custom", path: ["answers"], message: `Answer id does not exist in choices: ${id}` });
    }
    if (question.type === "single" && question.answers.length !== 1) {
      ctx.addIssue({ code: "custom", path: ["answers"], message: "A single question must have exactly 1 answer" });
    }
  });

export const quizPackSchema = z
  .strictObject({
    slug: slugSchema,
    name: text(100),
    description: text(1000).nullish().transform((v) => v ?? null),
    difficulty: difficultySchema.nullish().transform((v) => v ?? null),
    questions: z.array(questionSchema).min(1, "The pack has no questions").max(1000, "A pack can have at most 1000 questions"),
  })
  .superRefine((pack, ctx) => {
    for (const key of duplicates(pack.questions.map((q) => q.key))) {
      ctx.addIssue({ code: "custom", path: ["questions"], message: `Duplicate key: ${key}` });
    }
  });

export type QuizPackInput = z.output<typeof quizPackSchema>;
export type QuizFormat = "json" | "yaml";

export interface PackFile {
  format: QuizFormat;
  content: string;
}

export function detectFormat(filename: string): QuizFormat | null {
  if (/\.json$/i.test(filename)) return "json";
  if (/\.ya?ml$/i.test(filename)) return "yaml";
  return null;
}

function parseYaml(content: string): unknown {
  const doc = parseDocument(content);
  if (doc.errors.length > 0) throw doc.errors[0];
  // 数値を受け取る項目はないため、`1.50` が `1.5` に化けないよう元の表記を保持する
  visit(doc, {
    Scalar(_, node) {
      if (typeof node.value === "number" && node.source !== undefined) node.value = node.source;
    },
  });
  return doc.toJS();
}

const TYPE_NAMES: Record<string, string> = {
  string: "text",
  array: "a list",
  object: "a set of fields",
  boolean: "true or false",
};

const valueAt = (root: unknown, path: PropertyKey[]): unknown =>
  path.reduce<unknown>((value, key) => (value as Record<PropertyKey, unknown> | null | undefined)?.[key], root);

/** `questions.3.choices.1.label` → `Question 4 (`q4`), choices #2, label` */
function describeLocation(raw: unknown, path: PropertyKey[]): string {
  const parts: string[] = [];
  let rest = path;
  if (path[0] === "questions" && typeof path[1] === "number") {
    const key = valueAt(raw, ["questions", path[1], "key"]);
    parts.push(`Question ${path[1] + 1}${typeof key === "string" ? ` (\`${key}\`)` : ""}`);
    rest = path.slice(2);
  }
  for (const segment of rest) {
    if (typeof segment === "number") parts[parts.length - 1] += ` #${segment + 1}`;
    else parts.push(`\`${String(segment)}\``);
  }
  return parts.join(", ") || "File";
}

/** 検証ライブラリの既定の文言を、ファイルを直す人向けに言い換える。 */
function describeProblem(raw: unknown, issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case "invalid_type":
      return valueAt(raw, issue.path) === undefined
        ? "This field is required"
        : `Must be ${TYPE_NAMES[issue.expected] ?? issue.expected}`;
    case "unrecognized_keys":
      return `Unknown field: ${issue.keys.map((key) => `\`${key}\``).join(", ")}`;
    case "invalid_value":
      return `Must be ${issue.values.map((value) => `\`${String(value)}\``).join(" or ")}`;
    default:
      return issue.message;
  }
}

/** JSON / YAML を同じスキーマで検証し、正規化済みのパックを返す。 */
export function parseQuizPack(content: string, format: QuizFormat): QuizPackInput {
  let raw: unknown;
  try {
    const source = content.replace(/^\uFEFF/, "");
    raw = format === "json" ? JSON.parse(source) : parseYaml(source);
  } catch (error) {
    throw new UserFacingError(
      `Could not read the ${format.toUpperCase()} file. Fix this syntax error and try again:\n\`\`\`\n${error instanceof Error ? error.message.trim() : String(error)}\n\`\`\``,
    );
  }

  const result = quizPackSchema.safeParse(raw);
  if (result.success) return result.data;

  const { issues } = result.error;
  const lines = issues
    .slice(0, MAX_REPORTED_ISSUES)
    .map((issue) => `- ${describeLocation(raw, issue.path)}: ${describeProblem(raw, issue)}`);
  if (issues.length > MAX_REPORTED_ISSUES) lines.push(`- …and ${issues.length - MAX_REPORTED_ISSUES} more`);
  throw new UserFacingError(`The quiz pack was not saved. Fix these problems and try again:\n${lines.join("\n")}`);
}

/**
 * `parseQuizPack` で読み直せるファイルにする。省略時と同じ値の項目は書かない。
 * YAML が上限を超える場合は、より詰まった JSON にする。
 */
export function serializeQuizPack(pack: QuizPackInput): PackFile {
  const compact = (value: object) =>
    Object.fromEntries(Object.entries(value).filter(([key, v]) => v !== null && !(key === "enabled" && v === true)));
  const data = compact({ ...pack, questions: pack.questions.map(compact) });
  const yaml = stringify(data, { lineWidth: 0 });
  return new TextEncoder().encode(yaml).length <= MAX_FILE_BYTES
    ? { format: "yaml", content: yaml }
    : { format: "json", content: JSON.stringify(data) };
}
