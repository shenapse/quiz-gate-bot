import { UserFacingError } from "../errors";
import { normalizeCategory } from "./category";

export type QuizSource = "builtin" | "guild";

export interface GateRule {
  source: QuizSource;
  category: string;
  count: number;
}

export const MAX_RULES = 20;
export const MAX_QUESTIONS_PER_SESSION = 50;

/** `builtin:physics=5, guild:math/algebra=5` を解析する。区切りは `,` `、` 改行。 */
export function parseRules(input: string): GateRule[] {
  const parts = input
    .normalize("NFKC")
    .split(/[,、\n]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) throw new UserFacingError("rules が空です。例: `builtin:physics=5, guild:math/algebra=5`");
  if (parts.length > MAX_RULES) throw new UserFacingError(`rules は${MAX_RULES}件以内にしてください。`);

  const rules = parts.map((part): GateRule => {
    const match = /^(builtin|guild)\s*:\s*([^:=]+?)\s*=\s*(\d{1,4})$/i.exec(part);
    if (!match) {
      throw new UserFacingError(
        `rules の書式が正しくありません: \`${part}\`\n\`builtin:カテゴリ=問題数\` または \`guild:カテゴリ=問題数\` の形式で指定してください。`,
      );
    }
    const count = Number(match[3]);
    if (count < 1) throw new UserFacingError(`問題数は1以上にしてください: \`${part}\``);
    return {
      source: match[1]!.toLowerCase() as QuizSource,
      category: normalizeCategory(match[2]!),
      count,
    };
  });

  const total = rules.reduce((sum, rule) => sum + rule.count, 0);
  if (total > MAX_QUESTIONS_PER_SESSION) {
    throw new UserFacingError(`合計問題数は${MAX_QUESTIONS_PER_SESSION}問以内にしてください（現在 ${total}問）。`);
  }
  return rules;
}

export const formatRules = (rules: GateRule[]): string =>
  rules.map((rule) => `${rule.source}:${rule.category}=${rule.count}`).join(", ");
