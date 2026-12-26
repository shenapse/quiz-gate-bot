import type { QuestionSnapshot } from "./types";

export interface PassCriteria {
  passType: "all" | "percentage";
  passThreshold: number;
}

/** 選択が正解集合と完全一致したときのみ正解（部分点なし）。 */
export function isCorrect(question: Pick<QuestionSnapshot, "answers">, selected: readonly string[]): boolean {
  const chosen = new Set(selected);
  return chosen.size === question.answers.length && question.answers.every((id) => chosen.has(id));
}

export function scoreAnswers(questions: readonly QuestionSnapshot[], answers: readonly string[][]): number {
  return questions.filter((question, i) => isCorrect(question, answers[i] ?? [])).length;
}

export function isPassed(score: number, total: number, criteria: PassCriteria): boolean {
  if (total <= 0) return false;
  return criteria.passType === "all" ? score === total : score * 100 >= criteria.passThreshold * total;
}
