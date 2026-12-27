import type { Gate } from "../db/schema";
import { matchesCategory } from "./category";
import type { CategoryRef } from "./rules";
import { canDraw, type Candidate } from "./sampling";

export interface PackQuestion extends Candidate {
  packId: string;
}

/** `used` のカテゴリの問題から出題しうるゲートか */
export const usesCategories = (gate: Pick<Gate, "rules">, used: readonly CategoryRef[]): boolean =>
  gate.rules.some((rule) => used.some((c) => c.source === rule.source && matchesCategory(c.category, rule.category)));

export interface GateImpact {
  id: string;
  title: string;
  /** breaks: 変更によって出題できなくなる / unavailable: 変更の前から出題できず、変更後もできない / ok: 変更後に出題できる */
  status: "breaks" | "unavailable" | "ok";
}

/**
 * パックの有効な問題を `before` から `after` に置き換えたときの、関係するゲートへの影響。
 * ほかのパックの問題も含め、受験と同じ抽選で判定する。出題できなくなるゲートを先に並べる。
 */
export function assessImpact(
  gates: readonly Pick<Gate, "id" | "title" | "rules">[],
  others: readonly Candidate[],
  before: readonly Candidate[],
  after: readonly Candidate[],
): GateImpact[] {
  const changed = [...before, ...after];
  const impacts = gates
    .filter((gate) => usesCategories(gate, changed))
    .map(({ id, title, rules }): GateImpact => {
      if (canDraw([...others, ...after], rules)) return { id, title, status: "ok" };
      return { id, title, status: canDraw([...others, ...before], rules) ? "breaks" : "unavailable" };
    });
  return (["breaks", "unavailable", "ok"] as const).flatMap((status) => impacts.filter((impact) => impact.status === status));
}
