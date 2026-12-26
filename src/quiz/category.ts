import { UserFacingError } from "../errors";

const MAX_LENGTH = 200;

/**
 * `" Math / Linear Algebra "` → `"math/linear-algebra"`。
 * `,` `=` `:` はゲートの rules 構文の区切り文字なので使えない。
 */
export function normalizeCategory(input: string): string {
  const path = input
    .normalize("NFKC")
    .toLowerCase()
    .split("/")
    .map((segment) => segment.trim().replace(/\s+/g, "-"))
    .filter(Boolean)
    .join("/");
  if (!path) throw new UserFacingError("カテゴリが空です。");
  if (path.length > MAX_LENGTH) throw new UserFacingError(`カテゴリは${MAX_LENGTH}文字以内にしてください。`);
  if (/[,、=:]/.test(path)) throw new UserFacingError(`カテゴリに「,」「=」「:」は使えません: ${path}`);
  return path;
}

/** `selector` 自身、またはその配下のカテゴリなら true（どちらも正規化済みであること）。 */
export function matchesCategory(category: string, selector: string): boolean {
  return category === selector || category.startsWith(`${selector}/`);
}

/**
 * `category LIKE 'selector/%'` と等価な半開区間 `[from, to)`。
 * D1 の LIKE パターンは 50 バイトまでしか使えず深い階層や日本語で失敗するため範囲比較を使う。
 * `%` `_` のエスケープも不要で、category のインデックスも効く（`0` は `/` の次の文字）。
 */
export function descendantRange(selector: string): { from: string; to: string } {
  return { from: `${selector}/`, to: `${selector}0` };
}

export const categoryDepth = (category: string): number => category.split("/").length;

/** `a/b/c` → `["a", "a/b", "a/b/c"]` */
export function categoryAncestry(category: string): string[] {
  const segments = category.split("/");
  return segments.map((_, i) => segments.slice(0, i + 1).join("/"));
}
