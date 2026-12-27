import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { createDb } from "../src/db/client";
import type { Gate } from "../src/db/schema";
import { cancelDeparture, claimDepartures } from "../src/services/departures";
import { claimGrant, findPendingPass, findSession } from "../src/services/sessions";

it("carries over only attempts whose gate is known to be unchanged", async () => {
  const platform = await getPlatformProxy<{ DB: D1Database }>({ persist: false });
  try {
    const d1 = platform.env.DB;
    const apply = (name: string) =>
      d1.batch(readFileSync(`migrations/${name}.sql`, "utf8").split("--> statement-breakpoint").map((sql) => d1.prepare(sql)));
    await apply("0000_init");
    await apply("0001_error_log");

    await d1.exec(
      "INSERT INTO gates (id, guild_id, slug, title, role_id, rules_json, created_at, updated_at) VALUES ('g', '1', 'g', 'Gate', 'role', '[]', 100, 1000)",
    );
    const insert = (id: string, status: string, startedAt: number, gateId: string | null = "g", preview = 0) =>
      d1
        .prepare(
          "INSERT INTO quiz_sessions (id, guild_id, user_id, gate_id, is_preview, status, questions_snapshot_json, answers_json, total, started_at) VALUES (?1, '1', ?1, ?2, ?3, ?4, '[]', '[]', 1, ?5)",
        )
        .bind(id, gateId, preview, status, startedAt);
    await d1.batch([
      insert("active-new", "in_progress", 1001),
      insert("active-old", "in_progress", 999),
      insert("active-tie", "in_progress", 1000),
      insert("category", "in_progress", 1001, null, 1),
      insert("failed", "failed", 1001),
      insert("passed-new", "passed", 1001),
      insert("passed-old", "passed", 999),
      insert("passed-preview", "passed", 1001, "g", 1),
    ]);
    await apply("0002_session_safety");

    expect(await d1.prepare("SELECT revision FROM gates").first("revision")).toBe(1);
    const { results } = await d1.prepare("SELECT id, gate_revision AS revision, role_id AS role FROM quiz_sessions ORDER BY id").all();
    expect(results).toEqual([
      { id: "active-new", revision: 1, role: null },
      { id: "active-old", revision: null, role: null },
      { id: "active-tie", revision: null, role: null },
      { id: "category", revision: null, role: null },
      { id: "failed", revision: null, role: null },
      { id: "passed-new", revision: null, role: "role" },
      { id: "passed-old", revision: null, role: null },
      { id: "passed-preview", revision: null, role: null },
    ]);

    // 付与済みか分からない合格は付与待ちにしない
    await apply("0003_role_delivery");
    expect(await d1.prepare("SELECT count(*) AS n FROM quiz_sessions WHERE grant_status IS NULL AND grant_claimed_at IS NULL").first("n")).toBe(
      results.length,
    );

    // 既存のゲートは、受付中で必要なロールなしのまま引き継ぐ
    await apply("0004_gate_controls");
    expect(await d1.prepare("SELECT revision, required_role_id, paused_at FROM gates").first()).toEqual({
      revision: 1,
      required_role_id: null,
      paused_at: null,
    });
    expect(await d1.prepare("SELECT count(*) AS n FROM quiz_sessions").first("n")).toBe(results.length);

    // 既存のパックは、最初の revision から始める
    await d1.exec("INSERT INTO quiz_packs (id, guild_id, slug, name, created_at, updated_at) VALUES ('p', '1', 'p', 'Pack', 1, 1)");
    await apply("0005_pack_confirmations");
    expect(await d1.prepare("SELECT revision FROM quiz_packs").first("revision")).toBe(1);

    // 既存の受験はすべて残り、待機は解除されていない
    await apply("0006_attempt_management");
    expect(await d1.prepare("SELECT count(*) AS n FROM quiz_sessions WHERE cooldown_waived_at IS NULL").first("n")).toBe(results.length);

    // エラーログの設定は残し、新しいログは設定するまで投稿しない
    await d1.exec("INSERT INTO guild_settings (guild_id, log_channel_id, alert_role_id, updated_at) VALUES ('1', 'log', 'staff', 1)");
    await apply("0007_activity_logs");
    expect(await d1.prepare("SELECT * FROM guild_settings").first()).toEqual({
      guild_id: "1",
      log_channel_id: "log",
      alert_role_id: "staff",
      updated_at: 1,
      attempt_log_channel_id: null,
      admin_log_channel_id: null,
    });
    expect(await d1.prepare("SELECT count(*) AS n FROM quiz_sessions WHERE grant_failure_logged_at IS NULL").first("n")).toBe(results.length);

    // 既存の受験の問題と回答は、定期整理で保持期間を確認するまで残す
    await apply("0008_scheduled_cleanup");
    expect(await d1.prepare("SELECT count(*) AS n FROM quiz_sessions WHERE details_cleared_at IS NULL").first("n")).toBe(results.length);

    // 既存のゲートは制限時間なしのまま、受験中のものにも期限を付けない
    await apply("0009_timed_attempts");
    expect(await d1.prepare("SELECT time_limit_seconds, revision FROM gates").first()).toEqual({ time_limit_seconds: null, revision: 1 });
    expect(
      await d1
        .prepare("SELECT count(*) AS n FROM quiz_sessions WHERE expires_at IS NULL AND end_reason IS NULL AND timeout_log_pending = 0")
        .first("n"),
    ).toBe(results.length);

    // 受験中のものは、回答をまだ変更していないものとして続けられる
    await apply("0010_answer_check");
    expect(await d1.prepare("SELECT count(*) AS n FROM quiz_sessions WHERE answers_revision = 0").first("n")).toBe(results.length);

    // 単一ロールのゲートと、受験中・合格済み・付与待ちの受験は、外すロールのない同じ組として引き継ぐ
    await d1.exec("UPDATE quiz_sessions SET grant_status = 'pending', finished_at = 2000 WHERE id = 'passed-new'");
    await apply("0011_role_rewards");
    expect(
      await d1.prepare("SELECT role_id, extra_role_ids_json AS extra, remove_role_ids_json AS remove, roles_revision, revision, updated_at FROM gates").first(),
    ).toEqual({ role_id: "role", extra: "[]", remove: "[]", roles_revision: 1, revision: 1, updated_at: 1000 });
    expect(
      await d1
        .prepare(
          `SELECT count(*) AS n FROM quiz_sessions
          WHERE extra_role_ids_json = '[]' AND remove_role_ids_json = '[]' AND roles_revision = 1 AND role_progress_json = '{}'`,
        )
        .first("n"),
    ).toBe(results.length);
    const db = createDb(d1);
    // 後の移行で追加する列は、この時点ではまだない
    const gate = (await db.query.gates.findFirst({ columns: { id: true, roleId: true, rolesRevision: true } })) as Gate;
    const participant = { guildId: "1", userId: "passed-new" };
    expect(await findPendingPass(db, participant, gate, new Date(5000))).toMatchObject({ id: "passed-new", roleId: "role" });
    expect(await claimGrant(db, "passed-new", [], new Date(5000))).toMatchObject({ extraRoleIds: [], removeRoleIds: [], roleProgress: {} });
    // 索引だけを追加し、期限を過ぎた記録も移行の時点では消さない
    await apply("0012_attempt_retention");
    expect(await d1.prepare("SELECT count(*) AS n FROM quiz_sessions").first("n")).toBe(results.length);
    // 既存のゲートは停止も予約もせず、既存のパネルは残っているものとして、次の定期実行から確かめる
    await d1.exec("INSERT INTO panels (message_id, channel_id, guild_id, gate_id) VALUES ('m', 'c', '1', 'g')");
    await d1.exec("INSERT INTO panel_posts (gate_id, channel_id, claimed_at) VALUES ('g', 'c', 1)");
    await apply("0013_orphan_gates");
    expect(await d1.prepare("SELECT orphaned_at, orphan_notices, keep_without_panels, revision, updated_at FROM gates").first()).toEqual({
      orphaned_at: null,
      orphan_notices: 0,
      keep_without_panels: 0,
      revision: 1,
      updated_at: 1000,
    });
    expect(await d1.prepare("SELECT checked_at, missing_at, check_denied FROM panels").first()).toEqual({ checked_at: null, missing_at: null, check_denied: 0 });
    expect(await d1.prepare("SELECT unrecorded FROM panel_posts").first("unrecorded")).toBe(0);
    expect(await d1.prepare("SELECT count(*) AS n FROM quiz_sessions").first("n")).toBe(results.length);
    // 既存のサーバーは予約せず、次の定期実行から確かめる
    await apply("0014_departed_guilds");
    expect(await d1.prepare("SELECT count(*) AS n FROM guild_departures").first("n")).toBe(0);
    expect(await claimDepartures(db, [], new Date(5000), 10)).toEqual([{ guildId: "1", departedAt: null, checkedAt: new Date(5000) }]);
    await cancelDeparture(db, "1");
    // 既存のゲートは、不合格になっても何もしないまま引き継ぐ
    await apply("0015_fail_actions");
    expect(await d1.prepare("SELECT fail_action, fail_role_ids_json, revision, updated_at FROM gates").first()).toEqual({
      fail_action: "none",
      fail_role_ids_json: "[]",
      revision: 1,
      updated_at: 1000,
    });
    expect(await db.query.gates.findFirst()).toMatchObject({ failAction: "none", failRoleIds: [] });
    expect(await d1.prepare("SELECT count(*) AS n FROM quiz_sessions").first("n")).toBe(results.length);
    // 受験中のものも、開始時と同じゲートとして続けられる
    const active = { guildId: "1", userId: "active-new" };
    expect(await findSession({ db, now: () => new Date(5000) }, active, "active-new")).toMatchObject({ session: { status: "in_progress" } });
  } finally {
    await platform.dispose();
  }
});
