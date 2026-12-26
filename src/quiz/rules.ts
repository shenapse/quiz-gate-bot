import { UserFacingError } from "../errors";

export type QuizSource = "builtin" | "guild";

export interface CategoryRef {
  source: QuizSource;
  category: string;
}

export interface GateRule extends CategoryRef {
  count: number;
}

export const MAX_RULES = 20;
export const MAX_QUESTIONS_PER_SESSION = 50;

export const sameCategory = (a: CategoryRef, b: CategoryRef): boolean =>
  a.source === b.source && a.category === b.category;

export const totalQuestions = (rules: readonly GateRule[]): number => rules.reduce((sum, rule) => sum + rule.count, 0);

/** カテゴリの問題数を設定した新しいルールを返す。`count` が 0 ならそのカテゴリを外す。 */
export function withRule(rules: readonly GateRule[], target: CategoryRef, count: number): GateRule[] {
  const rule: GateRule = { source: target.source, category: target.category, count };
  const exists = rules.some((r) => sameCategory(r, target));
  const next = exists ? rules.map((r) => (sameCategory(r, target) ? rule : r)) : [...rules, rule];
  const result = next.filter((r) => r.count > 0);
  if (result.length > MAX_RULES) throw new UserFacingError(`You can choose at most ${MAX_RULES} categories.`);
  if (totalQuestions(result) > MAX_QUESTIONS_PER_SESSION) {
    throw new UserFacingError(`The total number of questions cannot exceed ${MAX_QUESTIONS_PER_SESSION}.`);
  }
  return result;
}

/**
 * カテゴリを表す短い識別子。カテゴリ名は最大200文字あり、
 * custom_id や選択肢の value の上限（100文字）に収まらないため使う。
 */
export async function categoryKey({ source, category }: CategoryRef): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${source}:${category}`));
  return [...new Uint8Array(digest).slice(0, 12)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
