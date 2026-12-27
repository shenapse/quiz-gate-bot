import type { QuestionSnapshot } from "./types";

export interface PassCriteria {
  passType: "all" | "percentage" | "count";
  /** percentage なら正答率（%）、count なら正答数。all では使わない */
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
  switch (criteria.passType) {
    case "all":
      return score === total;
    case "percentage":
      return score * 100 >= criteria.passThreshold * total;
    case "count":
      return score >= criteria.passThreshold;
  }
}

/** 必要な正答数が出題数を超えていて、全問正解しても合格できないか。出題内容が空の下書きは対象にしない */
export const isPassUnreachable = (total: number, criteria: PassCriteria): boolean => total > 0 && !isPassed(total, total, criteria);
