import { QuizNotReadyError } from "../errors";
import { categoryDepth, categoryLabel, matchesCategory } from "./category";
import type { GateRule, QuizSource } from "./rules";
import type { QuestionSnapshot } from "./types";

/** [0, 1) の乱数 */
export type Rng = () => number;

export interface Candidate {
  id: string;
  source: QuizSource;
  category: string;
}

export class InsufficientQuestionsError extends QuizNotReadyError {
  override name = "InsufficientQuestionsError";
  constructor(
    readonly rule: GateRule,
    readonly available: number,
  ) {
    super(
      `Not enough questions: "${categoryLabel(rule.category)}" needs ${rule.count}, but only ${available} are available without repeats.`,
    );
  }
}

export function shuffle<T>(items: readonly T[], rng: Rng = Math.random): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

/**
 * ルールごとに重複なく問題 id を抽選する。
 * カテゴリは木構造なので、深い（狭い）ルールから割り当てれば、
 * `math=5, math/algebra=5` のように重なるルールでも充足可能な限り必ず成功する。
 * 戻り値はルールの記述順、ルール内は candidates の並び順。
 */
export function drawQuestionIds(candidates: readonly Candidate[], rules: readonly GateRule[], rng: Rng = Math.random): string[] {
  const used = new Set<string>();
  const picked = new Map<GateRule, Set<string>>();
  const narrowestFirst = [...rules].sort((a, b) => categoryDepth(b.category) - categoryDepth(a.category));

  for (const rule of narrowestFirst) {
    const pool = candidates.filter(
      (c) => c.source === rule.source && !used.has(c.id) && matchesCategory(c.category, rule.category),
    );
    if (pool.length < rule.count) throw new InsufficientQuestionsError(rule, pool.length);
    const ids = shuffle(pool, rng)
      .slice(0, rule.count)
      .map((c) => c.id);
    for (const id of ids) used.add(id);
    picked.set(rule, new Set(ids));
  }

  return rules.flatMap((rule) => candidates.filter((c) => picked.get(rule)!.has(c.id)).map((c) => c.id));
}

/** 重複なく抽選できるだけの問題があるか */
export function canDraw(candidates: readonly Candidate[], rules: readonly GateRule[]): boolean {
  try {
    drawQuestionIds(candidates, rules);
    return true;
  } catch (error) {
    if (error instanceof InsufficientQuestionsError) return false;
    throw error;
  }
}

export function arrangeQuestions(
  questions: readonly QuestionSnapshot[],
  options: { shuffleQuestions: boolean; shuffleChoices: boolean },
  rng: Rng = Math.random,
): QuestionSnapshot[] {
  const ordered = options.shuffleQuestions ? shuffle(questions, rng) : [...questions];
  return options.shuffleChoices ? ordered.map((q) => ({ ...q, choices: shuffle(q.choices, rng) })) : ordered;
}
