/** メッセージをそのまま Discord の利用者へ見せてよいエラー */
export class UserFacingError extends Error {
  override name = "UserFacingError";
}

export const UNKNOWN_ACTION = "That action is no longer supported. Please start again from the panel.";
