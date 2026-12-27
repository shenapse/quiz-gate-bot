import { and, eq, exists, gt, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { gates, panelPosts, panels, type Gate } from "../db/schema";
import type { GateRule } from "../quiz/rules";
import { forgetMissingPanels, NO_RESERVATION } from "./orphans";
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
      | "failAction"
      | "failRoleIds"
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
 * 自動削除の予約は変えないが、下書きに戻したときは対象から外れるため取り消す。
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
      .set({
        ...changes,
        ...(changes.rules?.length === 0 && NO_RESERVATION),
        rolesRevision: nextRolesRevision(changes),
        revision: sql`${gates.revision} + 1`,
        updatedAt: now,
      })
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
    // 手動で停止したゲートは自動で削除しない
    .set({ pausedAt, ...(pausedAt && NO_RESERVATION) })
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
  const [[deleted]] = await db.batch([db.delete(gates).where(unchangedGate(gate)).returning(), forgetMissingPanels(db)]);
  return deleted;
}

/**
 * 自動削除の予約を取り消し、受付を元の状態に戻す。`keep` なら、今後も自動で停止・削除しない。
 * すぐに予約し直さないよう、削除済みのパネルの記録を消し、パネルを投稿したことがないゲートと同じに扱う。
 * `gate` を読み込んだ後に設定が変更されていれば、何もせず undefined を返す。
 */
export async function cancelOrphan(db: Db, gate: GateVersion, keep: boolean): Promise<Gate | undefined> {
  const [[updated]] = await db.batch([
    db
      .update(gates)
      .set({ ...NO_RESERVATION, ...(keep && { keepWithoutPanels: true }) })
      .where(unchangedGate(gate))
      .returning(),
    db
      .delete(panels)
      .where(
        and(
          eq(panels.guildId, gate.guildId),
          eq(panels.gateId, gate.id),
          isNotNull(panels.missingAt),
          exists(db.select({ id: gates.id }).from(gates).where(unchangedGate(gate))),
        ),
      ),
  ]);
  return updated;
}

/** 残す指定をやめ、記録できなかった投稿ももう使われていないものとして、自動の停止と削除の対象に戻す。 */
export async function allowCleanup(db: Db, gate: GateVersion, now: Date): Promise<Gate | undefined> {
  const [[updated]] = await db.batch([
    db.update(gates).set({ keepWithoutPanels: false }).where(unchangedGate(gate)).returning(),
    db
      .update(panelPosts)
      .set({ unrecorded: 0 })
      .where(
        and(
          eq(panelPosts.gateId, gate.id),
          // 投稿の途中のものは残す
          lte(panelPosts.claimedAt, new Date(now.getTime() - PANEL_POST_INTERVAL_MS)),
          exists(db.select({ id: gates.id }).from(gates).where(unchangedGate(gate))),
        ),
      ),
  ]);
  return updated;
}

/** 同じゲートのパネルを同じチャンネルへ続けて投稿できない時間。1回の投稿にかかる最大時間より長くする */
export const PANEL_POST_INTERVAL_MS = 30_000;

/**
 * 開始パネルを投稿してよければ記録して true。投稿中か、投稿した直後なら false。
 * 途中で処理が止まっても記録にない投稿が残ったと分かるよう、投稿の前に数えておき、recordPanel か releasePanelPost で戻す。
 */
export async function claimPanelPost(db: Db, gateId: string, channelId: string, now: Date): Promise<boolean> {
  const claimed = await db
    .insert(panelPosts)
    .values({ gateId, channelId, claimedAt: now, unrecorded: 1 })
    .onConflictDoUpdate({
      target: [panelPosts.gateId, panelPosts.channelId],
      set: { claimedAt: now, unrecorded: sql`${panelPosts.unrecorded} + 1` },
      setWhere: lte(panelPosts.claimedAt, new Date(now.getTime() - PANEL_POST_INTERVAL_MS)),
    })
    .returning();
  return claimed.length > 0;
}

/** 投稿されなかったことが確実なときに、すぐ投稿し直せるようにする。ほかに記録できなかった投稿があれば、その数は残す。 */
export async function releasePanelPost(db: Db, gateId: string, channelId: string, claimedAt: Date): Promise<void> {
  const mine = and(eq(panelPosts.gateId, gateId), eq(panelPosts.channelId, channelId));
  await db.batch([
    db
      .update(panelPosts)
      .set({
        unrecorded: sql`MAX(${panelPosts.unrecorded} - 1, 0)`,
        claimedAt: sql`CASE WHEN ${panelPosts.claimedAt} = ${claimedAt.getTime()} THEN 0 ELSE ${panelPosts.claimedAt} END`,
      })
      .where(mine),
    db.delete(panelPosts).where(and(mine, eq(panelPosts.claimedAt, new Date(0)), eq(panelPosts.unrecorded, 0))),
  ]);
}

/** 投稿したかもしれないのに記録できていないパネルがあるか。投稿の途中のものを含む */
export async function hasUnrecordedPost(db: Db, gateId: string): Promise<boolean> {
  const found = await db.query.panelPosts.findFirst({ where: and(eq(panelPosts.gateId, gateId), gt(panelPosts.unrecorded, 0)) });
  return found !== undefined;
}
