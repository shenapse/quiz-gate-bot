import { and, asc, eq, getTableColumns, isNotNull, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "../db/client";
import { gates, guildSettings, panelPosts, panels, type Gate, type Panel } from "../db/schema";
import { DAY_MS } from "./retention";

/*
 * 開始パネルがすべて削除されたゲートの自動停止と削除。
 * 誤って削除しないことを最優先とし、削除してよい条件は、読み取った値ではなく、変更する SQL の中で毎回確認する。
 */

/** 予約してから削除するまでの日数。変えるときは README も直す */
export const ORPHAN_DAYS = 30;
/** 予約してから再通知するまでの日数 */
export const REMIND_DAYS = 7;
/** 1つの投稿を確かめる間隔。定期実行の時刻のずれで1日飛ばさないよう、1日より少し短くする */
const CHECK_INTERVAL_MS = 23 * 60 * 60 * 1000;
/** 削除の直前に確かめた1件が有効な時間。残りのパネルは、予定日以降に確かめていれば、何日前でもよい */
const RECHECK_VALID_MS = 6 * 60 * 60 * 1000;
/** 投稿できなかった通知を、もう一度試すまでの間隔 */
const NOTICE_RETRY_MS = 6 * 60 * 60 * 1000;

/** 自動削除の予定日時。予約がなければ null */
export const deletionTime = ({ orphanedAt }: Pick<Gate, "orphanedAt">): Date | null =>
  orphanedAt && new Date(orphanedAt.getTime() + ORPHAN_DAYS * DAY_MS);

/** 新しい受験を受け付けていないか。手動の停止と、自動削除の予約による停止を含む */
export const isStopped = ({ pausedAt, orphanedAt }: Pick<Gate, "pausedAt" | "orphanedAt">): boolean => Boolean(pausedAt ?? orphanedAt);

/** 自動削除の予約がない状態。pausedAt は含めず、手動の停止を解除しない */
export const NO_RESERVATION = { orphanedAt: null, orphanNotices: 0, orphanNoticeTriedAt: null };

const ofGate = sql`${panels.guildId} = ${gates.guildId} AND ${panels.gateId} = ${gates.id}`;
const hasLivePanel = sql`EXISTS (SELECT 1 FROM ${panels} WHERE ${ofGate} AND ${panels.missingAt} IS NULL)`;

/**
 * 自動で停止・削除してよいゲート。下書き、手動で停止したもの、残すよう指定したもの、パネルを記録したことがないもの、
 * 削除を確認できていないパネルや、記録できなかった投稿があるものは含まない。
 */
const isOrphan = sql`(${gates.pausedAt} IS NULL
  AND ${gates.keepWithoutPanels} = 0
  AND json_array_length(${gates.rules}) > 0
  AND EXISTS (SELECT 1 FROM ${panels} WHERE ${ofGate} AND ${panels.missingAt} IS NOT NULL)
  AND NOT ${hasLivePanel}
  AND NOT EXISTS (SELECT 1 FROM ${panelPosts} WHERE ${panelPosts.gateId} = ${gates.id} AND ${panelPosts.unrecorded} > 0))`;

/** 予定日を過ぎたゲートか */
const isDue = (now: Date) => sql`${gates.orphanedAt} <= ${now.getTime() - ORPHAN_DAYS * DAY_MS}`;

const sibling = alias(panels, "sibling");
const hasPanel = (condition: SQL) =>
  sql`EXISTS (SELECT 1 FROM ${panels} AS ${sibling} WHERE ${sibling.guildId} = ${gates.guildId} AND ${sibling.gateId} = ${gates.id} AND ${condition})`;

/**
 * 予定日以降に、すべてのパネルの削除を確かめたか。削除された投稿の ID は復活しないため、確かめる時期はパネルごとに違ってよい。
 * 確かめた事実は missing_at に残り、投稿が見つかると消える。予約し直すと予定日が後になるため、前の予約での確認は使われない。
 */
const allConfirmed = sql`NOT ${hasPanel(sql`(${sibling.missingAt} IS NULL OR ${sibling.missingAt} < ${gates.orphanedAt} + ${ORPHAN_DAYS * DAY_MS})`)}`;

/** 少なくとも1つのパネルの削除を、直前に確かめたか */
const hasFreshCheck = (now: Date) => hasPanel(sql`${sibling.missingAt} >= ${now.getTime() - RECHECK_VALID_MS}`);

/** 条件を満たすゲートを停止し、削除を予約する。`gateId` を省略すると、すべてのサーバーのものを対象にする */
export const scheduleOrphans = (db: Db, now: Date, gateId?: string) =>
  db
    .update(gates)
    .set({ ...NO_RESERVATION, orphanedAt: now })
    .where(
      and(
        isNull(gates.orphanedAt),
        gateId === undefined
          ? sql`${gates.id} IN (SELECT ${panels.gateId} FROM ${panels} WHERE ${panels.missingAt} IS NOT NULL)`
          : eq(gates.id, gateId),
        isOrphan,
      ),
    );

/** 条件を満たさなくなった予約を取り消す。パネルの記録と同時に取り消せなかった場合も、ここで元に戻る */
const cancelOutdated = (db: Db) =>
  db.update(gates).set(NO_RESERVATION).where(and(isNotNull(gates.orphanedAt), sql`NOT ${isOrphan}`));

export async function reconcileOrphans(db: Db, now: Date): Promise<{ canceled: number; scheduled: number }> {
  const [canceled, scheduled] = await db.batch([cancelOutdated(db), scheduleOrphans(db, now)]);
  return { canceled: canceled.meta.changes, scheduled: scheduled.meta.changes };
}

/** 削除済みのゲートの、投稿も削除済みのパネルの記録を消す。ボタンを無効にする対象が残っていないため、すぐに消してよい */
export const forgetMissingPanels = (db: Db) =>
  db
    .delete(panels)
    .where(and(isNotNull(panels.missingAt), sql`NOT EXISTS (SELECT 1 FROM ${gates} WHERE ${gates.id} = ${panels.gateId})`));

/** 予約に使わないまま古くなった、削除済みのパネルの記録を消す */
export const purgeMissingPanels = (db: Db, now: Date) =>
  db.delete(panels).where(
    and(
      isNotNull(panels.missingAt),
      lte(panels.missingAt, new Date(now.getTime() - ORPHAN_DAYS * DAY_MS)),
      sql`NOT EXISTS (SELECT 1 FROM ${gates} WHERE ${gates.id} = ${panels.gateId} AND ${gates.orphanedAt} IS NOT NULL)`,
    ),
  );

/**
 * 予定日を過ぎ、その後にすべてのパネルの削除を確認し直し、直前にも1つは確認したゲートを、受験の記録とともに削除する。
 * 条件の確認と削除は1つの文で行い、直前の再投稿、停止、保存の指定などを見落とさない。
 */
export async function deleteOrphans(db: Db, now: Date, limit: number): Promise<Gate[]> {
  const [deleted] = await db.batch([
    db
      .delete(gates)
      .where(
        sql`rowid IN (SELECT rowid FROM ${gates} WHERE ${isDue(now)} AND ${isOrphan}
          AND ${allConfirmed} AND ${hasFreshCheck(now)}
          ORDER BY ${gates.orphanedAt} LIMIT ${limit})`,
      )
      .returning(),
    forgetMissingPanels(db),
  ]);
  return deleted;
}

// ---- パネルの記録と確認 ----------------------------------------------------

/**
 * 実在するパネルを記録し、そのゲートの自動削除の予約を取り消す。手動の停止はそのままにする。
 * 記録があれば表示中の内容は変えず、削除済みとしていたなら、残っているものに戻す。
 * `posted` は claimPanelPost で始めた投稿の結果で、記録できていない投稿の数を戻す。
 */
export async function recordPanel(
  db: Db,
  panel: Pick<Panel, "messageId" | "channelId" | "guildId" | "gateId">,
  renderedHash: string | null,
  now: Date,
  posted = false,
): Promise<void> {
  const { guildId, gateId, channelId } = panel;
  await db.batch([
    db
      .insert(panels)
      .values({ ...panel, renderedHash, checkedAt: now })
      .onConflictDoUpdate({
        target: panels.messageId,
        set: { missingAt: null, checkedAt: now, checkDenied: false },
        setWhere: and(eq(panels.guildId, guildId), eq(panels.gateId, gateId)),
      }),
    db
      .update(gates)
      .set(NO_RESERVATION)
      .where(and(eq(gates.guildId, guildId), eq(gates.id, gateId), isNotNull(gates.orphanedAt), hasLivePanel)),
    db
      .update(panelPosts)
      .set({ unrecorded: sql`${panelPosts.unrecorded} - 1` })
      .where(
        and(
          posted ? undefined : sql`0`,
          eq(panelPosts.gateId, gateId),
          eq(panelPosts.channelId, channelId),
          sql`${panelPosts.unrecorded} > 0`,
        ),
      ),
  ]);
}

/**
 * 投稿が残っているかを確かめるパネルを、処理する権利を得て返す。並行する実行と同じものは返さない。
 * 予定日を過ぎたゲートの再確認を先にし、残りは最後に確かめたのが古い順。削除済みのゲートのものは含まない。
 * 予定日以降に削除を確かめたパネルは、繰り返し確かめない。すべて確かめた後に削除が遅れたときだけ、
 * 最後に確かめたのが最も古い1つを確かめ直す。それが不明なら、次回は別のパネルを選ぶ。
 */
export async function claimPanelChecks(db: Db, now: Date, limit: number): Promise<Panel[]> {
  const gate = (condition: SQL) => sql`EXISTS (SELECT 1 FROM ${gates} WHERE ${ofGate} AND ${condition})`;
  const isUnconfirmed = sql`${panels.missingAt} < ${gates.orphanedAt} + ${ORPHAN_DAYS * DAY_MS}`;
  const isOldest = sql`NOT ${hasPanel(
    sql`(COALESCE(${sibling.checkedAt}, 0), ${sibling.messageId}) < (COALESCE(${panels.checkedAt}, 0), ${panels.messageId})`,
  )}`;
  const needsRecheck = sql`${isDue(now)} AND (${isUnconfirmed} OR (${allConfirmed} AND NOT ${hasFreshCheck(now)} AND ${isOldest}))`;
  const targets = sql`SELECT ${panels.messageId} FROM ${panels}
    WHERE ${or(isNull(panels.checkedAt), lte(panels.checkedAt, new Date(now.getTime() - CHECK_INTERVAL_MS)))}
      AND CASE WHEN ${panels.missingAt} IS NULL THEN ${gate(sql`1`)}
        ELSE ${gate(needsRecheck)} END
    ORDER BY ${panels.missingAt} IS NULL, ${asc(panels.checkedAt)}, ${asc(panels.messageId)} LIMIT ${limit}`;
  return db
    .update(panels)
    .set({ checkedAt: now })
    .where(sql`${panels.messageId} IN (${targets})`)
    .returning();
}

/** `denied` は権限不足で分からなかったもの、`skipped` は確かめていないもの。それ以外の不明なものは、記録を変えない */
export type CheckResults = Record<"present" | "missing" | "denied" | "skipped", string[]>;

/** 確認の結果を記録する。確認中にほかの処理が実在を記録したものは、変更しない。 */
export async function saveCheckResults(db: Db, claimedAt: Date, now: Date, results: CheckResults): Promise<void> {
  const mine = (ids: string[]) =>
    and(
      sql`${panels.messageId} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
      eq(panels.checkedAt, claimedAt),
    );
  await db.batch([
    db.update(panels).set({ missingAt: null, checkDenied: false }).where(mine(results.present)),
    db.update(panels).set({ missingAt: now, checkDenied: false }).where(mine(results.missing)),
    db.update(panels).set({ checkDenied: true }).where(mine(results.denied)),
    db.update(panels).set({ checkedAt: null }).where(mine(results.skipped)),
  ]);
}

// ---- 通知 ------------------------------------------------------------------

export interface OrphanNotice {
  gate: Gate;
  /** 1: 予約 / 2: 再通知 */
  stage: 1 | 2;
}

/** 予約か再通知をまだ知らせていないゲートを、通知する権利を得て返す。ログを設定していないサーバーのものは、設定されるまで待つ。 */
export async function claimOrphanNotices(db: Db, now: Date, limit: number): Promise<OrphanNotice[]> {
  const remindBefore = now.getTime() - REMIND_DAYS * DAY_MS;
  const claimed = await db
    .update(gates)
    .set({ orphanNoticeTriedAt: now })
    .where(
      sql`${gates.id} IN (SELECT ${gates.id} FROM ${gates}
        WHERE ${gates.orphanedAt} IS NOT NULL
          AND (${gates.orphanNotices} = 0 OR (${gates.orphanNotices} = 1 AND ${gates.orphanedAt} <= ${remindBefore}))
          AND (${gates.orphanNoticeTriedAt} IS NULL OR ${gates.orphanNoticeTriedAt} <= ${now.getTime() - NOTICE_RETRY_MS})
          AND EXISTS (SELECT 1 FROM ${guildSettings} WHERE ${guildSettings.guildId} = ${gates.guildId}
            AND (${guildSettings.adminLogChannelId} IS NOT NULL OR ${guildSettings.logChannelId} IS NOT NULL))
        ORDER BY ${gates.orphanNoticeTriedAt}, ${gates.orphanedAt} LIMIT ${limit})`,
    )
    .returning(getTableColumns(gates));
  // 最初の通知が遅れて再通知の時期を過ぎていれば、1回にまとめる
  return claimed.map((gate) => ({ gate, stage: gate.orphanedAt!.getTime() <= remindBefore ? 2 : 1 }));
}

/** 投稿できた通知を記録する。その間に予約が取り消されたか、やり直されていれば何もしない。 */
export async function finishOrphanNotice(db: Db, { gate, stage }: OrphanNotice): Promise<void> {
  await db
    .update(gates)
    .set({ orphanNotices: stage })
    .where(and(eq(gates.id, gate.id), eq(gates.orphanedAt, gate.orphanedAt!)));
}
