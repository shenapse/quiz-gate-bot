/** メッセージをそのまま Discord の利用者へ見せてよいエラー */
export class UserFacingError extends Error {
  override name = "UserFacingError";
}
