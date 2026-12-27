import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { Choice, QuestionSnapshot } from "../quiz/types";
import type { GateRule } from "../quiz/rules";
import type { PackFile } from "../quiz/format";
import type { RoleProgress } from "../services/roles";

const createdAt = () => integer("created_at", { mode: "timestamp_ms" }).notNull();
const updatedAt = () => integer("updated_at", { mode: "timestamp_ms" }).notNull();

export const quizPacks = sqliteTable(
  "quiz_packs",
  {
    id: text("id").primaryKey(),
    /** NULL = 全サーバー共通の組み込みパック / 非 NULL = そのサーバー専用 */
    guildId: text("guild_id"),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    difficulty: text("difficulty"),
    /** 廃止した URL 登録の名残。現在は使わない */
    sourceUrl: text("source_url"),
    /** 更新のたびに増える番号。確認の画面を出した後の、ほかの人による更新を見分ける */
    revision: integer("revision").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  // UNIQUE は NULL 同士を別値とみなすため、COALESCE で組み込みパックの slug 重複も防ぐ
  (t) => [uniqueIndex("quiz_packs_owner_slug_uq").on(sql`COALESCE(guild_id, '__builtin__')`, t.slug)],
);

export const questions = sqliteTable(
  "questions",
  {
    id: text("id").primaryKey(),
    packId: text("pack_id")
      .notNull()
      .references(() => quizPacks.id, { onDelete: "cascade" }),
    questionKey: text("question_key").notNull(),
    category: text("category").notNull(),
    type: text("type", { enum: ["single", "multiple"] }).notNull(),
    prompt: text("prompt").notNull(),
    choices: text("choices_json", { mode: "json" }).$type<Choice[]>().notNull(),
    answers: text("answers_json", { mode: "json" }).$type<string[]>().notNull(),
    explanation: text("explanation"),
    difficulty: text("difficulty"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  },
  (t) => [
    uniqueIndex("questions_pack_key_uq").on(t.packId, t.questionKey),
    index("questions_category_idx").on(t.category),
  ],
);

/** 確認待ちの、サーバー専用パックの更新または削除 */
export const packConfirmations = sqliteTable(
  "pack_confirmations",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id").notNull(),
    /** 操作した本人。ほかの人は確定できない */
    userId: text("user_id").notNull(),
    /** 確認の画面に示した時点の、対象のパックとその revision */
    packId: text("pack_id").notNull(),
    packRevision: integer("pack_revision").notNull(),
    /** 確認の画面に示した、出題できなくなるゲートの id */
    breakingGates: text("breaking_gates_json", { mode: "json" }).$type<string[]>().notNull(),
    /** アップロードされたファイル。NULL なら削除の確認 */
    upload: text("upload_json", { mode: "json" }).$type<PackFile>(),
    createdAt: createdAt(),
  },
  // 容量の大きい upload_json を読まずに、期限切れのものを探せるようにする
  (t) => [index("pack_confirmations_created_idx").on(t.createdAt)],
);

export const gates = sqliteTable(
  "gates",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id").notNull(),
    /** 旧コマンドでの識別名。新しいゲートでは id と同じ値 */
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    /** 合格者に付与するロールの1つ目。2つ目以降は extraRoleIds */
    roleId: text("role_id").notNull(),
    extraRoleIds: text("extra_role_ids_json", { mode: "json" }).$type<string[]>().notNull().default([]),
    /** 付与がすべて済んだ後に外すロール */
    removeRoleIds: text("remove_role_ids_json", { mode: "json" }).$type<string[]>().notNull().default([]),
    /** 付与するロールか外すロールが変わるたびに増える番号。元の組に戻しても、変更前の合格を使えないようにする */
    rolesRevision: integer("roles_revision").notNull().default(1),
    /** 本番の受験で不合格になった人への動作。role のときだけ failRoleIds を使う */
    failAction: text("fail_action", { enum: ["none", "role", "kick", "ban"] }).notNull().default("none"),
    /** 不合格になった人に付与するロール。failAction が role のとき以外は空 */
    failRoleIds: text("fail_role_ids_json", { mode: "json" }).$type<string[]>().notNull().default([]),
    passType: text("pass_type", { enum: ["all", "percentage", "count"] }).notNull().default("all"),
    /** passType が percentage なら正答率（%）、count なら正答数。all では使わない */
    passThreshold: integer("pass_threshold").notNull().default(100),
    cooldownSeconds: integer("cooldown_seconds").notNull().default(600),
    /** クイズ全体の制限時間。NULL なら制限なし（開始から24時間で無効になる） */
    timeLimitSeconds: integer("time_limit_seconds"),
    shuffleQuestions: integer("shuffle_questions", { mode: "boolean" }).notNull().default(true),
    shuffleChoices: integer("shuffle_choices", { mode: "boolean" }).notNull().default(true),
    showExplanations: integer("show_explanations", { mode: "boolean" }).notNull().default(false),
    /** 空なら下書き */
    rules: text("rules_json", { mode: "json" }).$type<GateRule[]>().notNull(),
    /** 変更のたびに増える番号。古い設定で始めた受験を見分ける */
    revision: integer("revision").notNull().default(1),
    /** 受験に必要なロール。NULL なら誰でも受験できる */
    requiredRoleId: text("required_role_id"),
    /** 一時停止した時刻。NULL なら受付中。始めた受験を続けられるよう、切り替えても revision と updatedAt は変えない */
    pausedAt: integer("paused_at", { mode: "timestamp_ms" }),
    /**
     * 記録済みの開始パネルがすべて削除されたと確認し、自動削除を予約した時刻。NULL なら予約なし。
     * 予約中は新しい受験を受け付けない。手動の停止と区別し、予約がなくなれば元の状態に戻るよう、pausedAt は変えない
     */
    orphanedAt: integer("orphaned_at", { mode: "timestamp_ms" }),
    /** 今の予約について済んだ通知の段階。0: なし / 1: 予約 / 2: 再通知 */
    orphanNotices: integer("orphan_notices").notNull().default(0),
    /** 今の予約について最後に通知を試みた時刻。同時に実行された定期処理による重複と、失敗の連続を防ぐ */
    orphanNoticeTriedAt: integer("orphan_notice_tried_at", { mode: "timestamp_ms" }),
    /** 管理者が、開始パネルがなくても自動で停止・削除しないよう指定したか */
    keepWithoutPanels: integer("keep_without_panels", { mode: "boolean" }).notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("gates_guild_slug_uq").on(t.guildId, t.slug),
    index("gates_orphaned_idx").on(t.orphanedAt).where(sql`orphaned_at IS NOT NULL`),
  ],
);

export const quizSessions = sqliteTable(
  "quiz_sessions",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    /** カテゴリプレビューでは NULL */
    gateId: text("gate_id").references(() => gates.id, { onDelete: "cascade" }),
    /** 開始時のゲートの revision。NULL はゲートなし、または設定が変わったか確認できない旧データ */
    gateRevision: integer("gate_revision"),
    /** 合格時のゲートのロールの組。roleId が NULL の場合や、合格後にゲートのロールの組が変わった場合は、付与も解除もしない */
    roleId: text("role_id"),
    extraRoleIds: text("extra_role_ids_json", { mode: "json" }).$type<string[]>().notNull().default([]),
    removeRoleIds: text("remove_role_ids_json", { mode: "json" }).$type<string[]>().notNull().default([]),
    rolesRevision: integer("roles_revision").notNull().default(1),
    /** ロールごとの付与・解除の結果。途中で失敗しても、済んだものを繰り返さずに残りから再開する */
    roleProgress: text("role_progress_json", { mode: "json" }).$type<RoleProgress>().notNull().default({}),
    /**
     * 合格に対するロールの付与と解除の状態。pending（終わっていない）の間だけ処理でき、granted になった合格は二度と使えない。
     * NULL は本番の合格以外、付与の記録がない旧データ、または別の合格で付与済みになったもの
     */
    grantStatus: text("grant_status", { enum: ["pending", "granted"] }),
    /** 付与の処理を始めた時刻。同時に複数の付与が走るのを防ぐ */
    grantClaimedAt: integer("grant_claimed_at", { mode: "timestamp_ms" }),
    isPreview: integer("is_preview", { mode: "boolean" }).notNull().default(false),
    previewLabel: text("preview_label"),
    status: text("status", { enum: ["in_progress", "passed", "failed"] }).notNull().default("in_progress"),
    questionsSnapshot: text("questions_snapshot_json", { mode: "json" }).$type<QuestionSnapshot[]>().notNull(),
    /** 出題順に並んだ、各問で選ばれた choice id */
    answers: text("answers_json", { mode: "json" }).$type<string[][]>().notNull(),
    /** 回答済みの数。受験中に total と等しければ、提出前の見直し中 */
    currentIndex: integer("current_index").notNull().default(0),
    /** 見直し中に回答を変更するたびに増える番号。古い画面からの変更や提出を見分ける */
    answersRevision: integer("answers_revision").notNull().default(0),
    score: integer("score").notNull().default(0),
    total: integer("total").notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    /** 制限時間の期限。開始時に決まり、再開しても変わらない。NULL なら制限なし */
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    /** 終了した時刻。時間切れなら、実際に処理した時刻ではなく期限の時刻 */
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    /** 提出せずに終わった理由。どちらも不合格になる。NULL なら提出したか、まだ終わっていない */
    endReason: text("end_reason", { enum: ["timed_out", "gave_up"] }),
    /** 時間切れを合否のログにまだ投稿していないか */
    timeoutLogPending: integer("timeout_log_pending", { mode: "boolean" }).notNull().default(false),
    /** 管理者が、この不合格による待機を解除した時刻。履歴と統計には影響しない */
    cooldownWaivedAt: integer("cooldown_waived_at", { mode: "timestamp_ms" }),
    /** 合格に対するロールの付与の失敗を、合否のログに投稿した時刻。再試行の連打で同じ通知を繰り返さないために使う */
    grantFailureLoggedAt: integer("grant_failure_logged_at", { mode: "timestamp_ms" }),
    /** 保持期間が過ぎ、問題と回答を消去した時刻（どちらも空の配列になる）。NULL なら残っている */
    detailsClearedAt: integer("details_cleared_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("quiz_sessions_lookup_idx").on(t.guildId, t.userId, t.gateId, t.status, t.finishedAt),
    // 集計が、容量の大きい問題と回答を含む行を読まずに済むようにする。終了した本番の受験だけを含める
    index("quiz_sessions_stats_idx")
      .on(t.guildId, t.gateId, t.userId, t.status, t.score, t.total, t.finishedAt)
      .where(sql`is_preview = 0 AND status <> 'in_progress'`),
    // 連打や並行開始で複数の受験を持てないようにする
    uniqueIndex("quiz_sessions_active_uq")
      .on(t.guildId, t.userId, t.gateId)
      .where(sql`status = 'in_progress' AND is_preview = 0`),
    // 定期整理が、対象の行だけを古い順に読めるようにする
    index("quiz_sessions_expiry_idx").on(t.startedAt).where(sql`is_preview = 1 OR status = 'in_progress'`),
    index("quiz_sessions_retention_idx").on(t.finishedAt).where(sql`is_preview = 0 AND status <> 'in_progress'`),
    index("quiz_sessions_details_idx")
      .on(t.finishedAt)
      .where(sql`is_preview = 0 AND status <> 'in_progress' AND details_cleared_at IS NULL`),
    index("quiz_sessions_deadline_idx")
      .on(t.expiresAt)
      .where(sql`is_preview = 0 AND status = 'in_progress' AND expires_at IS NOT NULL`),
    index("quiz_sessions_timeout_log_idx").on(t.finishedAt).where(sql`timeout_log_pending = 1`),
  ],
);

/** ゲートとチャンネルごとの、最後に開始パネルの投稿を始めた時刻。連打による重複投稿を防ぐ */
export const panelPosts = sqliteTable(
  "panel_posts",
  {
    gateId: text("gate_id")
      .notNull()
      .references(() => gates.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull(),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }).notNull(),
    /**
     * 投稿を始めたが、パネルとして記録できていないものの数。投稿の途中と、届いたか分からないもの、記録に失敗したものを含む。
     * 1つでもあれば、記録にないパネルが使われているかもしれないため、ゲートを自動で停止・削除しない
     */
    unrecorded: integer("unrecorded").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.gateId, t.channelId] })],
);

/**
 * 投稿済みの開始パネル。ゲートの変更を反映し、削除後はボタンを無効にするために使う。
 * ゲートを削除した後も無効化が済むまで残すため、gate_id に外部キーを付けない。
 */
export const panels = sqliteTable(
  "panels",
  {
    messageId: text("message_id").primaryKey(),
    channelId: text("channel_id").notNull(),
    guildId: text("guild_id").notNull(),
    gateId: text("gate_id").notNull(),
    /** 表示中の内容のハッシュ。NULL は不明（更新の途中、更新に失敗、または記録前に投稿されたもの） */
    renderedHash: text("rendered_hash"),
    /** 更新の処理を始めた時刻。処理中だけ入り、同時に複数の更新が走って古い内容で上書きするのを防ぐ */
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    /** 最後に更新を試みた時刻。成功すると NULL に戻る */
    attemptedAt: integer("attempted_at", { mode: "timestamp_ms" }),
    /** 投稿が残っているかを最後に確かめ始めた時刻。NULL なら次の確認で優先する */
    checkedAt: integer("checked_at", { mode: "timestamp_ms" }),
    /** 投稿かチャンネルの削除を最後に確認できた時刻。NULL なら残っているものとして扱う。ゲートを削除する直前に再確認するため、記録は残す */
    missingAt: integer("missing_at", { mode: "timestamp_ms" }),
    /** 最後の確認で、Bot の権限不足のため投稿が残っているか分からなかったか */
    checkDenied: integer("check_denied", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [
    index("panels_gate_idx").on(t.guildId, t.gateId),
    index("panels_check_idx").on(t.checkedAt),
    index("panels_missing_idx").on(t.missingAt).where(sql`missing_at IS NOT NULL`),
  ],
);

export const guildSettings = sqliteTable("guild_settings", {
  guildId: text("guild_id").primaryKey(),
  /** NULL ならエラーを投稿しない */
  logChannelId: text("log_channel_id"),
  /** 重大なエラーでメンションするロール */
  alertRoleId: text("alert_role_id"),
  /** 本番の受験の合否とロールの付与結果を投稿するチャンネル。NULL なら投稿しない */
  attemptLogChannelId: text("attempt_log_channel_id"),
  /** 管理操作を投稿するチャンネル。NULL なら投稿しない */
  adminLogChannelId: text("admin_log_channel_id"),
  updatedAt: updatedAt(),
});

/** 重大なエラーごとの、最後にメンションした時刻 */
export const alertMentions = sqliteTable(
  "alert_mentions",
  {
    guildId: text("guild_id").notNull(),
    key: text("key").notNull(),
    mentionedAt: integer("mentioned_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.guildId, t.key] })],
);

/**
 * データが残っているのに、Bot が参加していないサーバー。参加しているサーバーの行はない。
 * 参加か、署名を確認できた操作があれば行ごと消し、猶予を最初からにする。
 */
export const guildDepartures = sqliteTable("guild_departures", {
  guildId: text("guild_id").primaryKey(),
  /** 退出を最初に確認し、データの削除を予約した時刻。NULL なら、まだ確認できていない */
  departedAt: integer("departed_at", { mode: "timestamp_ms" }),
  /** 最後に個別の照会を始めた時刻。古いものから順に確かめる */
  checkedAt: integer("checked_at", { mode: "timestamp_ms" }).notNull(),
});

export type GuildSettings = typeof guildSettings.$inferSelect;
export type QuizPack = typeof quizPacks.$inferSelect;
export type PackConfirmation = typeof packConfirmations.$inferSelect;
export type Question = typeof questions.$inferSelect;
export type Gate = typeof gates.$inferSelect;
export type GuildDeparture = typeof guildDepartures.$inferSelect;
export type Panel = typeof panels.$inferSelect;
export type QuizSession = typeof quizSessions.$inferSelect;
