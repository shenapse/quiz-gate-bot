import { and, eq, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { gates, panelPosts, type Gate } from "../db/schema";
import type { GateRule } from "../quiz/rules";
import { settleGateTimeouts } from "./timeouts";

type GateVersion = Pick<Gate, "guildId" | "id" | "revision">;

const ownGate = (guildId: string, id: string) => and(eq(gates.guildId, guildId), eq(gates.id, id));

/** `gate` を読み込んだ時点から設定が変わっていないゲート。権限を確認したロールと違うロールのゲートを操作しないために使う */
const unchangedGate = (gate: GateVersion) => and(ownGate(gate.guildId, gate.id), eq(gates.revision, gate.revision));

export async function findGateById(db: Db, guildId: string, id: string): Promise<Gate | undefined> {
  return db.query.gates.findFirst({ where: ownGate(guildId, id) });
}

export async function listGates(db: Db, guildId: string): Promise<Gate[]> {
  return db.query.gates.findMany({ where: eq(gates.guildId, guildId), orderBy: [gates.createdAt, gates.id] });
}

export type GateProfile = Pick<Gate, "title" | "description" | "roleId"> & Partial<Pick<Gate, "extraRoleIds" | "removeRoleIds">>;
export type GateChanges = Partial<
  GateProfile &
    Pick<
      Gate,
      | "passType"
      | "passThreshold"
      | "cooldownSeconds"
      | "timeLimitSeconds"
      | "showExplanations"
      | "shuffleQuestions"
      | "shuffleChoices"
      | "requiredRoleId"
    > & {
      rules: GateRule[];
    }
>;

/** 出題内容が空の下書きとして作成する。 */
export async function createGate(db: Db, guildId: string, profile: GateProfile, now: Date): Promise<Gate> {
  const id = crypto.randomUUID();
  const [gate] = await db
    .insert(gates)
    .values({ ...profile, id, slug: id, guildId, rules: [], createdAt: now, updatedAt: now })
    .returning();
  return gate!;
}

/** ロールの組が実際に変わるときだけ1を足す。ほかの設定の変更では、付与待ちの合格を使えるままにする */
function nextRolesRevision({ roleId, extraRoleIds, removeRoleIds }: GateChanges) {
  const changed = [
    ...(roleId === undefined ? [] : [sql`${gates.roleId} <> ${roleId}`]),
    ...(extraRoleIds === undefined ? [] : [sql`${gates.extraRoleIds} <> ${JSON.stringify(extraRoleIds)}`]),
    ...(removeRoleIds === undefined ? [] : [sql`${gates.removeRoleIds} <> ${JSON.stringify(removeRoleIds)}`]),
  ];
  return changed.length ? sql`${gates.rolesRevision} + (${sql.join(changed, sql` OR `)})` : undefined;
}

/**
 * `gate` を読み込んだ後に別の変更が保存されていれば、上書きせず undefined を返す。
 * 変更すると受験中のものは無効になるため、すでに制限時間を過ぎていたものは、その前に不合格として確定する。
 */
export async function updateGate(
  db: Db,
  gate: GateVersion,
  changes: GateChanges,
  now: Date,
): Promise<Gate | undefined> {
  const [, [updated]] = await db.batch([
    settleGateTimeouts(db, gate, now),
    db
      .update(gates)
      .set({ ...changes, rolesRevision: nextRolesRevision(changes), revision: sql`${gates.revision} + 1`, updatedAt: now })
      .where(unchangedGate(gate))
      .returning(),
  ]);
  return updated;
}

/** `changed` は、すでに同じ状態だったなら false */
export interface PauseResult {
  gate: Gate;
  changed: boolean;
}

/** 連打や同時の操作でも、実際に切り替えた1回だけを `changed` とする。 */
async function setPausedAt(db: Db, gate: GateVersion, pausedAt: Date | null): Promise<PauseResult | undefined> {
  const [updated] = await db
    .update(gates)
    .set({ pausedAt })
    .where(and(unchangedGate(gate), pausedAt ? isNull(gates.pausedAt) : isNotNull(gates.pausedAt)))
    .returning();
  if (updated) return { gate: updated, changed: true };
  const current = await db.query.gates.findFirst({ where: unchangedGate(gate) });
  return current && { gate: current, changed: false };
}

/**
 * 新しい受験の受付を止める。始めた受験を続けられるよう、revision と updatedAt は変えない。
 * `gate` を読み込んだ後に設定が変更されていれば、停止せず undefined を返す。
 */
export const pauseGate = (db: Db, gate: GateVersion, now: Date) => setPausedAt(db, gate, now);

/** 受付を再開する。`gate` を読み込んだ後に設定が変更されていれば、再開せず undefined を返す。 */
export const resumeGate = (db: Db, gate: GateVersion) => setPausedAt(db, gate, null);

/** `gate` を読み込んだ後に設定が変更されていれば、削除せず undefined を返す。 */
export async function deleteGate(db: Db, gate: GateVersion): Promise<Gate | undefined> {
  const [deleted] = await db.delete(gates).where(unchangedGate(gate)).returning();
  return deleted;
}

/** 同じゲートのパネルを同じチャンネルへ続けて投稿できない時間。1回の投稿にかかる最大時間より長くする */
export const PANEL_POST_INTERVAL_MS = 30_000;

/** 開始パネルを投稿してよければ記録して true。投稿中か、投稿した直後なら false。 */
export async function claimPanelPost(db: Db, gateId: string, channelId: string, now: Date): Promise<boolean> {
  const claimed = await db
    .insert(panelPosts)
    .values({ gateId, channelId, claimedAt: now })
    .onConflictDoUpdate({
      target: [panelPosts.gateId, panelPosts.channelId],
      set: { claimedAt: now },
      setWhere: lte(panelPosts.claimedAt, new Date(now.getTime() - PANEL_POST_INTERVAL_MS)),
    })
    .returning();
  return claimed.length > 0;
}

/** 投稿されなかったことが確実なときに、すぐ投稿し直せるようにする。 */
export async function releasePanelPost(db: Db, gateId: string, channelId: string, claimedAt: Date): Promise<void> {
  await db
    .delete(panelPosts)
    .where(and(eq(panelPosts.gateId, gateId), eq(panelPosts.channelId, channelId), eq(panelPosts.claimedAt, claimedAt)));
}
