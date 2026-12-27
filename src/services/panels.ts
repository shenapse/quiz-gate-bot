import { and, asc, count, eq, inArray, isNull, lte, ne, notExists, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/client";
import { gates, panels, type Panel } from "../db/schema";

/** 更新の処理が途中で止まったとみなすまでの時間。1回の更新にかかる最大時間より長くする */
const PANEL_CLAIM_MS = 60_000;

/** 対象の開始パネル。`gateId` が null なら、サーバー内の削除済みのゲートのものすべて */
export interface PanelScope {
  guildId: string;
  gateId: string | null;
  messageId?: string;
}

type PanelRef = Pick<Panel, "messageId" | "channelId" | "guildId" | "gateId">;

const inScope = (db: Db, { guildId, gateId, messageId }: PanelScope) =>
  and(
    eq(panels.guildId, guildId),
    gateId === null
      ? notExists(db.select({ id: gates.id }).from(gates).where(eq(gates.id, panels.gateId)))
      : eq(panels.gateId, gateId),
    messageId === undefined ? undefined : eq(panels.messageId, messageId),
  );

/** `hash` の内容を表示していると確認できないもの */
const isStale = (hash: string): SQL => or(isNull(panels.renderedHash), ne(panels.renderedHash, hash))!;

/** 投稿した内容のハッシュとともに記録する。すでに記録があれば変更しない。 */
export async function registerPanel(db: Db, panel: PanelRef, renderedHash: string | null): Promise<void> {
  await db.insert(panels).values({ ...panel, renderedHash }).onConflictDoNothing();
}

export async function findPanel(db: Db, messageId: string): Promise<Panel | undefined> {
  return db.query.panels.findFirst({ where: eq(panels.messageId, messageId) });
}

export interface PanelCounts {
  total: number;
  stale: number;
}

export async function countPanels(db: Db, scope: PanelScope, hash: string): Promise<PanelCounts> {
  const [counts] = await db
    .select({ total: count(), stale: sql<number>`COUNT(CASE WHEN ${isStale(hash)} THEN 1 END)` })
    .from(panels)
    .where(inScope(db, scope));
  return counts!;
}

/**
 * 更新が必要なパネルを、処理する権利を得て返す。ほかのリクエストが処理中のものは含まない。
 * 失敗し続けるものがほかを妨げないよう、最後に試みたのが古いものから選ぶ。
 */
export async function claimStalePanels(
  db: Db,
  scope: PanelScope,
  hash: string,
  now: Date,
  { limit, attemptedBefore }: { limit: number; attemptedBefore?: Date },
): Promise<Panel[]> {
  const targets = db
    .select({ messageId: panels.messageId })
    .from(panels)
    .where(
      and(
        inScope(db, scope),
        isStale(hash),
        or(isNull(panels.claimedAt), lte(panels.claimedAt, new Date(now.getTime() - PANEL_CLAIM_MS))),
        attemptedBefore && or(isNull(panels.attemptedAt), lte(panels.attemptedAt, attemptedBefore)),
      ),
    )
    .orderBy(asc(panels.attemptedAt), asc(panels.messageId))
    .limit(limit);
  return db
    .update(panels)
    // 途中で処理が止まっても、更新済みと誤認しないようにする
    .set({ claimedAt: now, attemptedAt: now, renderedHash: null })
    .where(inArray(panels.messageId, targets))
    .returning();
}

/** 処理の結果を記録して権利を手放す。`done` は `hash` の内容になったもの、`removed` は記録が不要になったもの、`skipped` は試していないもの。 */
export async function releasePanels(
  db: Db,
  claimedAt: Date,
  hash: string,
  { done, removed, failed, skipped }: Record<"done" | "removed" | "failed" | "skipped", string[]>,
): Promise<void> {
  const mine = (ids: string[]) =>
    and(
      sql`${panels.messageId} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
      eq(panels.claimedAt, claimedAt),
    );
  await db.batch([
    db.update(panels).set({ renderedHash: hash, claimedAt: null, attemptedAt: null }).where(mine(done)),
    db.update(panels).set({ claimedAt: null }).where(mine(failed)),
    db.update(panels).set({ claimedAt: null, attemptedAt: null }).where(mine(skipped)),
    db.delete(panels).where(mine(removed)),
  ]);
}
