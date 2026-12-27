import { QuizNotReadyError } from "../errors";
import { categoryDepth, categoryLabel, matchesCategory } from "./category";
import type { CategoryRef, GateRule, QuizSource } from "./rules";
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

/** カテゴリごとの有効な問題数。配下のカテゴリの問題は含まない */
export interface CategoryCount extends CategoryRef {
  questionCount: number;
}

export interface RuleCheck {
  rule: GateRule;
  /** カテゴリと、その配下にある問題数 */
  matching: number;
  /** そのうち、同じゲートのより狭いルールに割り当てた後に残る問題数。`rule.count` より少なければ出題できない */
  available: number;
}

export const isShort = ({ rule, available }: RuleCheck): boolean => available < rule.count;

/**
 * 重複なく出題できる問題数をルールごとに調べる。戻り値は深い（狭い）ルールの順。
 * カテゴリは木構造なので、深いルールから割り当てれば、
 * `math=5, math/algebra=5` のように重なるルールでも充足可能な限り必ず足りる。
 */
export function checkRules(counts: readonly CategoryCount[], rules: readonly GateRule[]): RuleCheck[] {
  const narrowestFirst = [...rules].sort((a, b) => categoryDepth(b.category) - categoryDepth(a.category));
  const checks: RuleCheck[] = [];
  for (const rule of narrowestFirst) {
    const within = (c: CategoryRef) => c.source === rule.source && matchesCategory(c.category, rule.category);
    const matching = counts.reduce((sum, c) => sum + (within(c) ? c.questionCount : 0), 0);
    const taken = checks.reduce((sum, c) => sum + (within(c.rule) ? Math.min(c.rule.count, c.available) : 0), 0);
    checks.push({ rule, matching, available: matching - taken });
  }
  return checks;
}

function countByCategory(candidates: readonly Candidate[]): CategoryCount[] {
  const counts = new Map<string, CategoryCount>();
  for (const { source, category } of candidates) {
    const key = `${source}:${category}`;
    const entry = counts.get(key);
    if (entry) entry.questionCount++;
    else counts.set(key, { source, category, questionCount: 1 });
  }
  return [...counts.values()];
}

/**
 * ルールごとに重複なく問題 id を抽選する。足りるかの判定と割り当ての順番は checkRules による。
 * 戻り値はルールの記述順、ルール内は candidates の並び順。
 */
export function drawQuestionIds(candidates: readonly Candidate[], rules: readonly GateRule[], rng: Rng = Math.random): string[] {
  const used = new Set<string>();
  const picked = new Map<GateRule, Set<string>>();
  const checks = checkRules(countByCategory(candidates), rules);
  const short = checks.find(isShort);
  if (short) throw new InsufficientQuestionsError(short.rule, short.available);

  for (const { rule } of checks) {
    const pool = candidates.filter(
      (c) => c.source === rule.source && !used.has(c.id) && matchesCategory(c.category, rule.category),
    );
    const ids = shuffle(pool, rng)
      .slice(0, rule.count)
      .map((c) => c.id);
    for (const id of ids) used.add(id);
    picked.set(rule, new Set(ids));
  }

  return rules.flatMap((rule) => candidates.filter((c) => picked.get(rule)!.has(c.id)).map((c) => c.id));
}

/** 重複なく抽選できるだけの問題があるか */
export const canDraw = (candidates: readonly Candidate[], rules: readonly GateRule[]): boolean =>
  !checkRules(countByCategory(candidates), rules).some(isShort);

export function arrangeQuestions(
  questions: readonly QuestionSnapshot[],
  options: { shuffleQuestions: boolean; shuffleChoices: boolean },
  rng: Rng = Math.random,
): QuestionSnapshot[] {
  const ordered = options.shuffleQuestions ? shuffle(questions, rng) : [...questions];
  return options.shuffleChoices ? ordered.map((q) => ({ ...q, choices: shuffle(q.choices, rng) })) : ordered;
}
