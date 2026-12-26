export type QuestionType = "single" | "multiple";

export interface Choice {
  id: string;
  label: string;
}

/** 受験開始時点の問題。以後パックが更新されても受験中の内容は変わらない。 */
export interface QuestionSnapshot {
  questionId: string;
  category: string;
  type: QuestionType;
  prompt: string;
  choices: Choice[];
  answers: string[];
  explanation: string | null;
  difficulty: string | null;
}
