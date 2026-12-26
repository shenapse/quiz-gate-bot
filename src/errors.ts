/** メッセージをそのまま Discord の利用者へ見せてよいエラー */
export class UserFacingError extends Error {
  override name = "UserFacingError";
}

/** 設定や問題を直すまで、誰もクイズを開始できない状態を表すエラー */
export class QuizNotReadyError extends UserFacingError {
  override name = "QuizNotReadyError";
}
