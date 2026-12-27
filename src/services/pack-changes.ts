import { and, eq, gt, lte, or } from "drizzle-orm";
import type { Db } from "../db/client";
import { packConfirmations, type PackConfirmation } from "../db/schema";
import type { SqlStatement } from "../quiz/pack-sql";
import type { QuizState } from "./packs";

/** 確認の画面を出してから、確定できなくなるまでの時間 */
export const CONFIRMATION_TTL_MS = 15 * 60 * 1000;

interface Owner {
  guildId: string;
  userId: string;
}

const own = ({ guildId, userId }: Owner, id: string) =>
  and(eq(packConfirmations.id, id), eq(packConfirmations.guildId, guildId), eq(packConfirmations.userId, userId));

/** 確認待ちとして残す。同じ人が同じパックについて前に出した確認は、使えなくする。 */
export async function createConfirmation(
  db: Db,
  values: Omit<PackConfirmation, "id" | "createdAt">,
  now: Date,
): Promise<string> {
  const id = crypto.randomUUID();
  await db.batch([
    db.delete(packConfirmations).where(
      or(
        lte(packConfirmations.createdAt, new Date(now.getTime() - CONFIRMATION_TTL_MS)),
        and(
          eq(packConfirmations.guildId, values.guildId),
          eq(packConfirmations.userId, values.userId),
          eq(packConfirmations.packId, values.packId),
        ),
      ),
    ),
    db.insert(packConfirmations).values({ ...values, id, createdAt: now }),
  ]);
  return id;
}

/** 本人が同じサーバーで出した、期限内でまだ使っていない確認を読み込む。 */
export async function findConfirmation(db: Db, owner: Owner, id: string, now: Date): Promise<PackConfirmation | undefined> {
  return db.query.packConfirmations.findFirst({
    where: and(own(owner, id), gt(packConfirmations.createdAt, new Date(now.getTime() - CONFIRMATION_TTL_MS))),
  });
}

/** 取り消した確認を返す。すでに使われたか、本人のものでなければ undefined。 */
export async function discardConfirmation(db: Db, owner: Owner, id: string): Promise<PackConfirmation | undefined> {
  const [discarded] = await db.delete(packConfirmations).where(own(owner, id)).returning();
  return discarded;
}

export const buildPackDelete = (guildId: string, packId: string): SqlStatement => ({
  // 問題は外部キーの cascade で削除される
  sql: "DELETE FROM quiz_packs WHERE guild_id = ? AND id = ?",
  params: [guildId, packId],
});

const GUARD_FAILED = "NOT NULL constraint failed: pack_confirmations.id";

/**
 * ゲートとパックが `state` を読み込んだ時点のままで、確認がまだ使われていないときだけ成功する SQL。
 * そうでなければ制約違反を起こし、同じ batch の変更をすべて取り消す。
 */
function buildGuard({ guildId, gates, packs }: QuizState, confirmationId: string | null): SqlStatement {
  const expected = JSON.stringify([...gates, ...packs].map(({ id, revision }) => `${id}:${revision}`));
  return {
    sql: `WITH current AS (
  SELECT id || ':' || revision AS version FROM gates WHERE guild_id = ?
  UNION ALL SELECT id || ':' || revision FROM quiz_packs WHERE guild_id IS NULL OR guild_id = ?
)
INSERT INTO pack_confirmations (id) SELECT NULL
WHERE (SELECT count(*) FROM current) <> json_array_length(?)
  OR EXISTS (SELECT 1 FROM current WHERE version NOT IN (SELECT value FROM json_each(?)))
  OR NOT EXISTS (SELECT 1 WHERE ? IS NULL UNION ALL SELECT 1 FROM pack_confirmations WHERE id = ?)`,
    params: [guildId, guildId, expected, expected, confirmationId, confirmationId],
  };
}

/**
 * パックの変更を、影響を判定した `state` から何も変わっていないときだけ1トランザクションで保存する。
 * `confirmationId` があれば同時に使用済みにする。保存しなかったときは false。
 */
export async function applyPackChange(
  d1: D1Database,
  state: QuizState,
  change: SqlStatement[],
  confirmationId: string | null,
): Promise<boolean> {
  const statements: SqlStatement[] = [
    buildGuard(state, confirmationId),
    { sql: "DELETE FROM pack_confirmations WHERE id = ?", params: [confirmationId] },
    ...change,
  ];
  try {
    await d1.batch(statements.map(({ sql, params }) => d1.prepare(sql).bind(...params)));
    return true;
  } catch (error) {
    if (String(error).includes(GUARD_FAILED)) return false;
    throw error;
  }
}
