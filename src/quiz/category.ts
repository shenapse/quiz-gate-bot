import { UserFacingError } from "../errors";

const MAX_LENGTH = 200;

/**
 * `" Math / Linear Algebra "` → `"math/linear-algebra"`。
 * `,` `=` `:` は使えない。
 */
export function normalizeCategory(input: string): string {
  const path = input
    .normalize("NFKC")
    .toLowerCase()
    .split("/")
    .map((segment) => segment.trim().replace(/\s+/g, "-"))
    .filter(Boolean)
    .join("/");
  if (!path) throw new UserFacingError("Category is empty.");
  if (path.length > MAX_LENGTH) throw new UserFacingError(`Category must be ${MAX_LENGTH} characters or fewer.`);
  if (/[,、=:]/.test(path)) throw new UserFacingError(`Category cannot contain ',', '=' or ':': ${path}`);
  return path;
}

/** 表示用の名前。`maths/year-5-6/number` → `"Maths › Year 5–6 › Number"` */
export function categoryLabel(category: string): string {
  return category
    .split("/")
    .map((segment) => {
      const words = segment.replace(/(?<=\d)-(?=\d)/g, "–").replace(/-/g, " ");
      return words.charAt(0).toUpperCase() + words.slice(1);
    })
    .join(" › ");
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
