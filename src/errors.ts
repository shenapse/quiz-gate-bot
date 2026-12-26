/** メッセージをそのまま Discord の利用者へ見せてよいエラー */
export class UserFacingError extends Error {
  override name = "UserFacingError";
}

export const UNKNOWN_ACTION = "That action is no longer supported. Please start again from the panel.";

/** 設定や問題を直すまで、誰もクイズを開始できない状態を表すエラー */
export class QuizNotReadyError extends UserFacingError {
  override name = "QuizNotReadyError";
}
