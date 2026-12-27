import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Gate } from "../src/db/schema";
import { GUILD_CHECK_CRON } from "../src/handlers/guild-checks";
import { MAX_PANEL_CHECKS, PANEL_CHECK_CRON } from "../src/handlers/panel-checks";
import worker from "../src/index";
import { claimPanelPost, createGate, pauseGate, releasePanelPost, resumeGate, updateGate } from "../src/services/gates";
import { claimPanelChecks, deleteOrphans, recordPanel, reconcileOrphans, saveCheckResults } from "../src/services/orphans";
import { updateLogSettings } from "../src/services/settings";
import { BOT, BOT_ROLE, CHANNEL, createHarness, defaultRespond, GUILD, guildRoles, OTHER_GUILD, question, ROLE, rules, USER, type Harness } from "./helpers";

let h: Harness;
const log = vi.spyOn(console, "log").mockImplementation(() => {});
const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.dispose());
beforeEach(async () => {
  await h.reset();
  gone.clear();
  await h.seed([question("1"), question("2")]);
  await h.createGate();
  await updateLogSettings(h.db, GUILD, { logChannelId: ERROR_LOG, adminLogChannelId: ADMIN_LOG }, h.state.now);
  h.state.respond = discord;
  log.mockClear();
  errorLog.mockClear();
});

const DAY = 24 * 60 * 60;
const GONE_CHANNEL = "400000000000000002";
const ERROR_LOG = "400000000000000008";
const ADMIN_LOG = "400000000000000009";
const text = (message: any): string => JSON.stringify(message.data);

/** 削除された投稿の ID */
const gone = new Set<string>();
const isMessage = (url: string) => /\/channels\/\d+\/messages\/\d+$/.test(url);
const messageOf = (url: string) => url.split("/").at(-1)!;
/** 投稿とチャンネルの状態を再現する Discord */
const discord = (url: string, method = "GET"): Response => {
  if (!isMessage(url)) return defaultRespond(url, method);
  if (url.includes(GONE_CHANNEL)) return Response.json({ code: 10003 }, { status: 404 });
  if (gone.has(messageOf(url))) return Response.json({ code: 10008 }, { status: 404 });
  return Response.json({ id: messageOf(url) });
};
/** 投稿の読み取りにだけ別の応答を返す */
const onRead = (respond: (url: string) => Response) => {
  h.state.respond = (url, method) => (isMessage(url) && method === "GET" ? respond(url) : discord(url, method));
};
const on = (path: RegExp, respond: () => Response) => {
  h.state.respond = (url, method) => (path.test(url) ? respond() : discord(url, method));
};

const gate = async (): Promise<Gate> => (await h.db.query.gates.findFirst())!;
const act = async (action: string, options = {}) => h.admin(`admin:${action}:${await h.gateId()}`, options);
const rows = async (table: string) => (await h.d1.prepare(`SELECT * FROM ${table}`).all<Record<string, any>>()).results;
const post = async (channel = CHANNEL) => {
  const reply = await act("channel", {
    values: [channel],
    data: { component_type: 8, resolved: { channels: { [channel]: { id: channel, permissions: "3072" } } } },
  });
  h.advance(30);
  return reply;
};
const lastPanel = async () => (await rows("panels")).at(-1)!.message_id as string;
/** パネルを投稿し、Discord 上で直接削除する */
const postAndDelete = async () => {
  await post();
  gone.add(await lastPanel());
};
const check = async () => {
  log.mockClear();
  h.state.requests = [];
  await h.checkPanels();
  return JSON.parse(log.mock.calls.at(-1)![0]);
};
const nextDay = (days = 1) => {
  h.advance(days * DAY);
  return check();
};
/** 通知の投稿先と題名 */
const notices = () =>
  h.state.requests
    .filter((r) => r.method === "POST")
    .map((r) => ({ channel: r.url.split("/").at(-2), embed: JSON.parse(r.init!.body as string).embeds[0] }));
const press = (message: object = {}, who = {}) =>
  h.gateId().then((id) => h.click(`quiz:start:${id}`, who, undefined, { id: "8001", channel_id: CHANNEL, flags: 0, ...message }));
/** 停止して削除を予約した状態にする */
const orphan = async () => {
  await postAndDelete();
  await nextDay();
  expect((await gate()).orphanedAt).toEqual(h.state.now);
};

it("runs on its own schedule, separate from the hourly cleanup", async () => {
  const crons = /crons = \[(.*)\]/.exec(readFileSync("wrangler.toml", "utf8"))![1]!;
  expect(JSON.parse(`[${crons}]`)).toEqual(["17 * * * *", PANEL_CHECK_CRON, GUILD_CHECK_CRON]);
  const run = (cron: string) => worker.scheduled({ scheduledTime: h.state.now.getTime(), cron, noRetry: () => {} }, h.env);
  await run(PANEL_CHECK_CRON);
  await run("17 * * * *");
  expect(log.mock.calls.map(([line]) => JSON.parse(line).message)).toEqual(["Panel check", "Scheduled cleanup"]);
});

describe("checking whether panels still exist", () => {
  it("reads each panel about once a day, and changes nothing while it exists", async () => {
    await post();
    expect(await check()).toMatchObject({ present: 0, missing: 0 });
    expect(await nextDay()).toMatchObject({ present: 1, missing: 0, unknown: 0, scheduled: 0 });
    h.advance(20 * 60);
    expect(await check()).toMatchObject({ present: 0 });
    expect(h.state.requests).toHaveLength(0);
    expect(await nextDay()).toMatchObject({ present: 1 });
    expect((await gate()).orphanedAt).toBeNull();
  });

  it.each([
    ["a deleted message", CHANNEL],
    ["a deleted channel", GONE_CHANNEL],
  ])("stops the gate and schedules its deletion after %s", async (_, channel) => {
    await post(channel);
    gone.add(await lastPanel());
    const before = await gate();
    expect(await nextDay()).toMatchObject({ missing: 1, scheduled: 1, notices: 1, deleted: 0 });
    // 始めていた受験を続けられるよう、revision は変えない。手動の停止とは区別する
    expect(await gate()).toMatchObject({ orphanedAt: h.state.now, pausedAt: null, revision: before.revision, updatedAt: before.updatedAt });
    for (const who of [{}, { roles: [ROLE] }]) expect(text(await h.start(who))).toContain("quiz is paused");
  });

  it.each<[string, () => void]>([
    ["no access to the channel", () => onRead(() => Response.json({ code: 50001 }, { status: 403 }))],
    ["rate limits", () => onRead(() => Response.json({ code: 10008 }, { status: 429 }))],
    ["server errors", () => onRead(() => new Response("", { status: 503 }))],
    ["network failures", () => onRead(() => { throw new Error("offline"); })],
    ["a 404 without a code", () => onRead(() => new Response("Not Found", { status: 404 }))],
    ["a general 404", () => onRead(() => Response.json({ code: 0, message: "404: Not Found" }, { status: 404 }))],
    ["an unknown server", () => onRead(() => Response.json({ code: 10004 }, { status: 404 }))],
    ["a code nested in another error", () => onRead(() => Response.json({ code: 0, errors: { code: 10008 } }, { status: 404 }))],
    ["a success without the message", () => onRead(() => Response.json({}))],
    ["an unreadable channel list", () => on(/\/guilds\/\d+\/channels$/, () => new Response("", { status: 500 }))],
    ["an empty channel list", () => on(/\/guilds\/\d+\/channels$/, () => Response.json([]))],
    ["a channel that is not in the list", () => on(/\/guilds\/\d+\/channels$/, () => Response.json([{ id: "1", permission_overwrites: [] }]))],
    ["a channel whose permissions are not given", () => on(/\/guilds\/\d+\/channels$/, () => Response.json([{ id: CHANNEL }]))],
    ["unreadable roles", () => on(/\/guilds\/\d+\/roles$/, () => new Response("", { status: 403 }))],
    ["a bot that is no longer in the server", () => on(new RegExp(`/members/${BOT}$`), () => Response.json({ code: 10007 }, { status: 404 }))],
    ["a channel that still exists", () => onRead(() => Response.json({ code: 10003 }, { status: 404 }))],
  ])("does not treat %s as a deletion", async (_, setUp) => {
    await postAndDelete();
    setUp();
    for (let day = 0; day < 40; day += 10) expect(await nextDay(10)).toMatchObject({ missing: 0, unknown: 1, scheduled: 0, deleted: 0 });
    expect(await rows("panels")).toMatchObject([{ missing_at: null }]);
    expect(notices()).toHaveLength(0);
    expect(text(await h.start())).toContain("Question 1 / 2");
  });

  it.each<[string, RegExp, unknown]>([
    ["an empty channel list", /\/guilds\/\d+\/channels$/, []],
    ["a channel list that is not a list", /\/guilds\/\d+\/channels$/, {}],
    ["channels without IDs", /\/guilds\/\d+\/channels$/, [{}]],
    ["an empty entry among the channels", /\/guilds\/\d+\/channels$/, [{ id: CHANNEL, permission_overwrites: [] }, null]],
    ["a partly broken channel list", /\/guilds\/\d+\/channels$/, [{ id: CHANNEL, permission_overwrites: [] }, {}]],
    ["channel IDs of the wrong kind", /\/guilds\/\d+\/channels$/, [{ id: 1 }, { id: "" }]],
    ["channels of another server", /\/guilds\/\d+\/channels$/, [{ id: CHANNEL, guild_id: OTHER_GUILD, permission_overwrites: [] }]],
    ["roles without IDs", /\/guilds\/\d+\/roles$/, [{}]],
    ["an empty member", new RegExp(`/members/${BOT}$`), {}],
  ])("does not treat %s in a successful response as a deleted channel", async (_, path, body) => {
    await post(GONE_CHANNEL);
    on(path, () => Response.json(body));
    expect(await nextDay()).toMatchObject({ missing: 0, unknown: 1, scheduled: 0 });
    expect(await rows("panels")).toMatchObject([{ missing_at: null }]);
    // 正しい一覧が返れば、チャンネルの削除と判断できる
    h.state.respond = discord;
    expect(await nextDay()).toMatchObject({ missing: 1, scheduled: 1 });
  });

  it("does not trust the history permission when a channel's overwrites are broken", async () => {
    await postAndDelete();
    on(/\/guilds\/\d+\/channels$/, () => Response.json([{ id: CHANNEL, permission_overwrites: [{}] }]));
    expect(await nextDay()).toMatchObject({ missing: 0, unknown: 1, scheduled: 0 });
  });

  it.each<[string, object[], boolean]>([
    ["everyone is denied the history", [{ id: GUILD, type: 0, allow: "0", deny: "65536" }], false],
    ["everyone is denied the channel", [{ id: GUILD, type: 0, allow: "0", deny: "1024" }], false],
    ["the bot's role is denied the history", [{ id: BOT_ROLE, type: 0, allow: "0", deny: "65536" }], false],
    ["the bot itself is denied the history", [{ id: BOT_ROLE, type: 0, allow: "65536", deny: "0" }, { id: BOT, type: 1, allow: "0", deny: "65536" }], false],
    ["the bot's role is allowed again", [{ id: GUILD, type: 0, allow: "0", deny: "66560" }, { id: BOT_ROLE, type: 0, allow: "66560", deny: "0" }], true],
    ["only another role is denied", [{ id: ROLE, type: 0, allow: "0", deny: "66560" }], true],
  ])("needs permission to read the history: %s", async (_, permission_overwrites, readable) => {
    await postAndDelete();
    on(/\/guilds\/\d+\/channels$/, () => Response.json([{ id: CHANNEL, permission_overwrites }]));
    expect(await nextDay()).toMatchObject({ missing: Number(readable), scheduled: Number(readable) });
    const diagnosis = text(await h.admin(`admin:diagnose:${await h.gateId()}:0`));
    expect(diagnosis.includes("Read Message History")).toBe(!readable);
  });

  it("accepts an administrator bot whatever the channel says", async () => {
    await postAndDelete();
    h.state.respond = (url, method) => {
      if (/\/roles$/.test(url)) return Response.json(guildRoles({ bot: { permissions: "8" } }));
      if (/\/guilds\/\d+\/channels$/.test(url)) return Response.json([{ id: CHANNEL, permission_overwrites: [{ id: GUILD, type: 0, allow: "0", deny: "66560" }] }]);
      return discord(url, method);
    };
    expect(await nextDay()).toMatchObject({ missing: 1 });
  });

  it("keeps the gate while another panel exists or cannot be checked", async () => {
    await postAndDelete();
    await post();
    const other = await rows("panels").then((all) => all.map((p) => p.message_id as string).find((id) => !gone.has(id))!);
    expect(await nextDay()).toMatchObject({ present: 1, missing: 1, scheduled: 0 });
    expect(text(await act("gate"))).toContain("Start panels: 1");
    onRead(() => Response.json({ code: 50001 }, { status: 403 }));
    expect(await nextDay()).toMatchObject({ missing: 0, unknown: 1, scheduled: 0 });
    // 最後のパネルの削除が確認できた時点で予約する
    h.state.respond = discord;
    gone.add(other);
    expect(await nextDay()).toMatchObject({ missing: 1, scheduled: 1 });
  });

  it("goes through many panels in order, within the request limit", async () => {
    const { id } = await gate();
    const total = MAX_PANEL_CHECKS * 2 + 3;
    await h.d1.batch(
      Array.from({ length: total }, (_, i) =>
        h.d1.prepare("INSERT INTO panels (message_id, channel_id, guild_id, gate_id) VALUES (?, ?, ?, ?)").bind(String(9000 + i), CHANNEL, GUILD, id),
      ),
    );
    const seen: string[] = [];
    for (let run = 0; run < 3; run++) {
      await check();
      expect(h.state.requests.length).toBeLessThanOrEqual(MAX_PANEL_CHECKS);
      seen.push(...h.state.requests.map((r) => messageOf(r.url)));
      h.advance(20 * 60);
    }
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
  });

  it("stays within the request limit when every panel is in a different server, and continues in the next run", async () => {
    for (let i = 0; i < MAX_PANEL_CHECKS; i++) {
      const guildId = String(110000000000000000n + BigInt(i));
      const created = await createGate(h.db, guildId, { title: `G${i}`, description: null, roleId: ROLE }, h.state.now);
      await updateGate(h.db, created, { rules: rules("builtin:math=2") }, h.state.now);
      await recordPanel(h.db, { messageId: String(9000 + i), channelId: GONE_CHANNEL, guildId, gateId: created.id }, null, h.state.now);
      await updateLogSettings(h.db, guildId, { logChannelId: ERROR_LOG, adminLogChannelId: ADMIN_LOG }, h.state.now);
    }
    h.advance(DAY);
    let missing = 0;
    for (let run = 0; run < 4; run++) {
      const result = await check();
      missing += result.missing;
      expect(result.unknown).toBe(0);
      expect(h.state.requests.length).toBeLessThanOrEqual(50);
      h.advance(20 * 60);
    }
    expect(missing).toBe(MAX_PANEL_CHECKS);
  });

  it("stops at a rate limit and checks the rest in the next run", async () => {
    await post();
    await post();
    h.advance(DAY);
    onRead(() => new Response("", { status: 429, headers: { "Retry-After": "60" } }));
    expect(await check()).toMatchObject({ unknown: 1, skipped: 1 });
    h.state.respond = discord;
    h.advance(20 * 60);
    expect(await check()).toMatchObject({ present: 1 });
  });

  it("does not check the same panel twice when runs overlap", async () => {
    await postAndDelete();
    h.advance(DAY);
    h.state.requests = [];
    await Promise.all([h.checkPanels(), h.checkPanels()]);
    expect(h.state.requests.filter((r) => isMessage(r.url))).toHaveLength(1);
    expect(notices()).toHaveLength(2);
    expect((await gate()).orphanNotices).toBe(1);
  });

  it("does not overwrite a panel that was found again during the check", async () => {
    await post();
    h.advance(DAY);
    const claimedAt = h.state.now;
    const [panel] = await claimPanelChecks(h.db, claimedAt, 10);
    h.advance(1);
    await recordPanel(h.db, panel!, null, h.state.now);
    await saveCheckResults(h.db, claimedAt, h.state.now, { present: [], missing: [panel!.messageId], denied: [], skipped: [] });
    expect(await rows("panels")).toMatchObject([{ missing_at: null }]);
  });
});

describe("deletions noticed while updating panels", () => {
  it("are handled in the same way", async () => {
    await postAndDelete();
    const saved = text(await act("cooldown", { values: ["60"] }));
    expect(saved).toContain("the gate will be deleted <t:");
    expect((await gate()).orphanedAt).toEqual(h.state.now);
    expect(text(await act("gate"))).toContain("admin:cancel-cleanup:");
    // 通知は次の定期実行で投稿する
    expect(await check()).toMatchObject({ notices: 1 });
    expect(notices().map((n) => n.channel)).toEqual([ADMIN_LOG, ERROR_LOG]);
  });

  it("are not trusted without permission to read the history", async () => {
    await postAndDelete();
    on(/\/guilds\/\d+\/channels$/, () => Response.json([{ id: CHANNEL, permission_overwrites: [{ id: GUILD, type: 0, allow: "0", deny: "65536" }] }]));
    expect(text(await act("cooldown", { values: ["60"] }))).toContain(`Could not update 1 start panel in <#${CHANNEL}>`);
    expect((await gate()).orphanedAt).toBeNull();
    expect(await rows("panels")).toMatchObject([{ missing_at: null, claimed_at: null }]);
  });

  it("never schedule a paused gate", async () => {
    await postAndDelete();
    await act("pause");
    expect(await gate()).toMatchObject({ orphanedAt: null, pausedAt: h.state.now });
    expect(await rows("panels")).toMatchObject([{ missing_at: h.state.now.getTime() }]);
    expect(await nextDay(40)).toMatchObject({ scheduled: 0, deleted: 0 });
  });
});

describe("notices", () => {
  it("are posted when the deletion is scheduled and 7 days later, without mentioning anyone", async () => {
    await orphan();
    const deletesAt = h.state.now.getTime() / 1000 + 30 * DAY;
    expect(notices().map((n) => n.channel)).toEqual([ADMIN_LOG, ERROR_LOG]);
    expect(notices()[0]!.embed.description).toContain(`<t:${deletesAt}:F>`);
    expect(notices()[0]!.embed.description).toContain("**Keep gate**");
    expect(h.state.requests.at(-1)!.init!.body).toContain('"allowed_mentions":{"parse":[]}');

    expect(await nextDay(6.9)).toMatchObject({ notices: 0 });
    expect(await nextDay(0.1)).toMatchObject({ notices: 1 });
    expect(notices()[0]!.embed.title).toContain("Reminder");
    expect(notices()[0]!.embed.description).toContain(`<t:${deletesAt}:F>`);
    for (let i = 0; i < 3; i++) expect(await nextDay()).toMatchObject({ notices: 0 });
  });

  it("are retried after a failure, and are posted once when both logs share a channel", async () => {
    await updateLogSettings(h.db, GUILD, { logChannelId: ADMIN_LOG }, h.state.now);
    await postAndDelete();
    on(/\/messages$/, () => new Response("", { status: 403 }));
    expect(await nextDay()).toMatchObject({ scheduled: 1, notices: 0 });
    h.state.respond = discord;
    h.advance(20 * 60);
    expect(await check()).toMatchObject({ notices: 0 });
    h.advance(6 * 60 * 60);
    expect(await check()).toMatchObject({ notices: 1 });
    expect(notices()).toHaveLength(1);
  });

  it("wait until a log is set up", async () => {
    await updateLogSettings(h.db, GUILD, { logChannelId: null, adminLogChannelId: null }, h.state.now);
    await orphan();
    expect(notices()).toHaveLength(0);
    await updateLogSettings(h.db, GUILD, { logChannelId: ERROR_LOG }, h.state.now);
    expect(await check()).toMatchObject({ notices: 1 });
    expect(notices().map((n) => n.channel)).toEqual([ERROR_LOG]);
  });
});

describe("deletion", () => {
  it("happens 30 days later, after checking again, and only takes the gate and its attempts", async () => {
    await h.finish(await h.start(), true);
    await orphan();
    expect(await nextDay(29.9)).toMatchObject({ deleted: 0, missing: 0 });
    expect(await rows("quiz_sessions")).toHaveLength(1);

    expect(await nextDay(0.1)).toMatchObject({ missing: 1, deleted: 1 });
    expect(h.state.requests.some((r) => isMessage(r.url))).toBe(true);
    expect(notices()[0]!.embed.title).toContain("deleted automatically");
    for (const table of ["gates", "quiz_sessions", "panels", "panel_posts"]) expect(await rows(table)).toHaveLength(0);
    expect(h.state.requests.some((r) => r.url.includes("/roles/"))).toBe(false);
    expect(text(await h.admin("admin:gates:0"))).not.toContain("still has");
  });

  it("waits as long as the last check is not certain", async () => {
    await orphan();
    onRead(() => Response.json({ code: 50001 }, { status: 403 }));
    expect(await nextDay(30)).toMatchObject({ unknown: 1, deleted: 0 });
    expect(await nextDay()).toMatchObject({ unknown: 1, deleted: 0 });
    h.state.respond = discord;
    expect(await nextDay()).toMatchObject({ missing: 1, deleted: 1 });
  });

  it("needs every panel to be checked after the date, and one of them just before the deletion", async () => {
    await postAndDelete();
    await orphan();
    h.advance(30 * DAY);
    const [first] = await rows("panels");
    // 1つだけ確認し直しても削除しない
    await h.d1.prepare("UPDATE panels SET missing_at = ? WHERE message_id = ?").bind(h.state.now.getTime(), first!.message_id).run();
    expect(await deleteOrphans(h.db, h.state.now, 10)).toHaveLength(0);
    await h.d1.prepare("UPDATE panels SET missing_at = ?").bind(h.state.now.getTime()).run();
    // 直前の確認が1つもなければ削除しない
    expect(await deleteOrphans(h.db, new Date(h.state.now.getTime() + 7 * 60 * 60 * 1000), 10)).toHaveLength(0);
    // 1つを確かめ直せば、残りの確認は古くてもよい
    const later = new Date(h.state.now.getTime() + 7 * 60 * 60 * 1000);
    await h.d1.prepare("UPDATE panels SET missing_at = ? WHERE message_id = ?").bind(later.getTime(), first!.message_id).run();
    expect(await deleteOrphans(h.db, later, 10)).toHaveLength(1);
  });

  describe("with several panels", () => {
    const HOUR = 60 * 60;
    const reads = () => h.state.requests.filter((r) => isMessage(r.url)).map((r) => messageOf(r.url));
    /** `count` 個のパネルがすべて削除され、予定日を迎えた状態にする。確認の順（古い順）に ID を返す */
    const due = async (count: number) => {
      for (let i = 0; i < count; i++) await postAndDelete();
      h.advance(DAY);
      for (let left = count; left > 0; left -= MAX_PANEL_CHECKS) await check();
      expect((await gate()).orphanedAt).toEqual(h.state.now);
      h.advance(30 * DAY);
      return (await rows("panels")).map((p) => p.message_id as string).sort();
    };
    const deny = (denied: Set<string>) =>
      onRead((url) => (denied.has(messageOf(url)) ? Response.json({ code: 50001 }, { status: 403 }) : discord(url)));
    /** 確認はすべて済んだが、削除できないまま日が過ぎた状態にする */
    const confirmedLongAgo = async (count: number) => {
      const ids = await due(count);
      await h.d1.prepare("UPDATE panels SET missing_at = ?1, checked_at = ?1").bind(h.state.now.getTime()).run();
      h.advance(2 * DAY);
      return ids;
    };

    it("keeps what was confirmed while another panel cannot be checked for days", async () => {
      const [first, second] = await due(2);
      deny(new Set([second!]));
      expect(await check()).toMatchObject({ missing: 1, unknown: 1, deleted: 0 });
      for (let day = 0; day < 3; day++) {
        expect(await nextDay()).toMatchObject({ missing: 0, unknown: 1, deleted: 0 });
        expect(reads()).toEqual([second]);
      }
      h.state.respond = discord;
      expect(await nextDay()).toMatchObject({ missing: 1, unknown: 0, deleted: 1 });
      expect(reads()).toEqual([second]);
      expect(reads()).not.toContain(first);
    });

    it("finishes even when the checks are split over more than 6 hours", async () => {
      const ids = await due(MAX_PANEL_CHECKS * 2 + 3);
      const seen: string[] = [];
      for (const [missing, deleted] of [[MAX_PANEL_CHECKS, 0], [MAX_PANEL_CHECKS, 0], [3, 1]]) {
        expect(await check()).toMatchObject({ missing, deleted });
        expect(h.state.requests.length).toBeLessThanOrEqual(50);
        seen.push(...reads());
        h.advance(13 * HOUR);
      }
      expect(seen.sort()).toEqual(ids);
    });

    it("checks a single panel again when the deletion was delayed", async () => {
      await confirmedLongAgo(3);
      expect(await deleteOrphans(h.db, h.state.now, 10)).toHaveLength(0);
      expect(await check()).toMatchObject({ missing: 1, deleted: 1 });
      expect(reads()).toHaveLength(1);
    });

    it("tries another panel when the last check is not certain", async () => {
      const [first, second] = await confirmedLongAgo(2);
      deny(new Set([first!]));
      expect(await check()).toMatchObject({ missing: 0, unknown: 1, deleted: 0 });
      expect(reads()).toEqual([first]);
      h.advance(20 * 60);
      expect(await check()).toMatchObject({ missing: 1, deleted: 1 });
      expect(reads()).toEqual([second]);
    });

    it.each([
      ["the last check finds a panel", async (id: string) => void gone.delete(id)],
      ["a confirmed panel is pressed", async (id: string) => void (await press({ id }))],
      ["a new panel is posted", async () => void (await post())],
      ["the gate is paused", async () => void (await act("pause"))],
    ])("cancels the deletion when %s", async (_, happen) => {
      const [first] = await confirmedLongAgo(2);
      await happen(first!);
      expect(await check()).toMatchObject({ deleted: 0 });
      expect((await gate()).orphanedAt).toBeNull();
    });

    it("does not carry confirmations over to a later schedule", async () => {
      await confirmedLongAgo(2);
      await pauseGate(h.db, await gate(), h.state.now);
      await resumeGate(h.db, await gate());
      expect(await check()).toMatchObject({ scheduled: 1, deleted: 0 });
      expect(await nextDay(29)).toMatchObject({ missing: 0, deleted: 0 });
      expect(await nextDay()).toMatchObject({ missing: 2, deleted: 1 });
    });

    it("deletes once when runs overlap, and not at all if a panel is found during the last check", async () => {
      const [first] = await confirmedLongAgo(2);
      const claimedAt = h.state.now;
      const [panel] = await claimPanelChecks(h.db, claimedAt, 10);
      expect(panel!.messageId).toBe(first);
      h.advance(1);
      await recordPanel(h.db, panel!, null, h.state.now);
      await saveCheckResults(h.db, claimedAt, h.state.now, { present: [], missing: [first!], denied: [], skipped: [] });
      expect(await deleteOrphans(h.db, h.state.now, 10)).toHaveLength(0);

      gone.add(first!);
      await nextDay();
      h.advance(30 * DAY);
      await Promise.all([h.checkPanels(), h.checkPanels()]);
      expect(log.mock.calls.map(([line]) => JSON.parse(line).deleted).slice(-2).sort()).toEqual([0, 1]);
      expect(await rows("gates")).toHaveLength(0);
    });
  });

  it("is canceled when the panel turns out to exist", async () => {
    await orphan();
    gone.clear();
    expect(await nextDay(30)).toMatchObject({ present: 1, canceled: 1, deleted: 0 });
    expect((await gate()).orphanedAt).toBeNull();
    expect(text(await h.start())).toContain("Question 1 / 2");
  });

  it("checks every condition in the database at the moment of deletion", async () => {
    await orphan();
    h.advance(30 * DAY);
    await h.d1.prepare("UPDATE panels SET missing_at = ?").bind(h.state.now.getTime()).run();
    const original = await gate();
    const blockers = [
      ["UPDATE gates SET paused_at = 1", "UPDATE gates SET paused_at = NULL"],
      ["UPDATE gates SET keep_without_panels = 1", "UPDATE gates SET keep_without_panels = 0"],
      ["UPDATE gates SET rules_json = '[]'", `UPDATE gates SET rules_json = '${JSON.stringify(original.rules)}'`],
      ["UPDATE gates SET orphaned_at = NULL", `UPDATE gates SET orphaned_at = ${original.orphanedAt!.getTime()}`],
      [`INSERT INTO panels (message_id, channel_id, guild_id, gate_id) VALUES ('1', '1', '${GUILD}', '${original.id}')`, "DELETE FROM panels WHERE message_id = '1'"],
      [`INSERT INTO panel_posts (gate_id, channel_id, claimed_at, unrecorded) VALUES ('${original.id}', '1', 1, 1)`, "DELETE FROM panel_posts WHERE channel_id = '1'"],
    ];
    for (const [block, restore] of blockers) {
      await h.d1.prepare(block!).run();
      expect(await deleteOrphans(h.db, h.state.now, 10), block).toHaveLength(0);
      await h.d1.prepare(restore!).run();
    }
    const runs = await Promise.all([deleteOrphans(h.db, h.state.now, 10), deleteOrphans(h.db, h.state.now, 10)]);
    expect(runs.flat()).toHaveLength(1);
  });

  it("leaves other gates and servers alone", async () => {
    // 以降は gateId() がどちらのゲートを返すか決まらないため、先に投稿する
    await postAndDelete();
    const other = await createGate(h.db, OTHER_GUILD, { title: "Other", description: null, roleId: ROLE }, h.state.now);
    await updateGate(h.db, other, { rules: rules("builtin:math=2") }, h.state.now);
    await recordPanel(h.db, { messageId: "7001", channelId: CHANNEL, guildId: OTHER_GUILD, gateId: other.id }, null, h.state.now);
    await nextDay();
    expect(await nextDay(30)).toMatchObject({ deleted: 1 });
    expect(await rows("gates")).toMatchObject([{ id: other.id, orphaned_at: null }]);
    expect(await rows("panels")).toMatchObject([{ message_id: "7001" }]);
  });
});

describe("gates that are never cleaned up", () => {
  it("are drafts, unposted gates and gates that are kept", async () => {
    expect(await nextDay(40)).toMatchObject({ scheduled: 0 });
    await act("keep");
    await postAndDelete();
    // 空のルールに戻された、削除済みのパネルがある下書き
    const draft = await createGate(h.db, GUILD, { title: "Draft", description: null, roleId: ROLE }, h.state.now);
    await recordPanel(h.db, { messageId: "7002", channelId: GONE_CHANNEL, guildId: GUILD, gateId: draft.id }, null, h.state.now);
    expect(await nextDay()).toMatchObject({ missing: 2, scheduled: 0 });
    expect(await nextDay(40)).toMatchObject({ scheduled: 0, deleted: 0 });
    expect(await rows("gates")).toHaveLength(2);
  });

  it("include gates with a panel that may have been posted but is not on record", async () => {
    await postAndDelete();
    // 届いたか分からない投稿
    on(/\/messages$/, () => { throw new Error("offline"); });
    await post();
    h.state.respond = discord;
    expect(text(await act("gate"))).toContain("could not be recorded");
    expect(await nextDay()).toMatchObject({ missing: 1, scheduled: 0 });
    // 定期整理の後も、記録できなかったことは残る
    await h.scheduled();
    expect(await nextDay()).toMatchObject({ scheduled: 0 });

    // 管理者が、残っていないことを確かめて対象に戻せる
    expect(text(await act("allow-cleanup"))).toContain("Automatic cleanup: On");
    expect(await check()).toMatchObject({ scheduled: 1 });
  });

  it("do not include gates whose post was certainly rejected", async () => {
    await postAndDelete();
    on(/\/messages$/, () => new Response("", { status: 403 }));
    await post();
    h.state.respond = discord;
    expect(await rows("panel_posts")).toMatchObject([]);
    expect(await nextDay()).toMatchObject({ scheduled: 1 });
  });

  it("keep earlier unrecorded posts when a later one in the same channel succeeds or is rejected", async () => {
    const { id } = await gate();
    await claimPanelPost(h.db, id, CHANNEL, h.state.now);
    h.advance(30);
    await claimPanelPost(h.db, id, CHANNEL, h.state.now);
    await releasePanelPost(h.db, id, CHANNEL, h.state.now);
    expect(await rows("panel_posts")).toMatchObject([{ unrecorded: 1 }]);
    await post();
    expect(await rows("panel_posts")).toMatchObject([{ unrecorded: 1 }]);
  });
});

describe("cancelling the deletion", () => {
  it("by posting a new panel accepts attempts again", async () => {
    await orphan();
    const reply = text(await post());
    expect(reply).toContain("Posted the start panel");
    expect(reply).not.toContain("Will be deleted");
    expect(h.state.requests.filter((r) => /\/messages$/.test(r.url)).at(0)!.init!.body).not.toContain("is paused");
    expect((await gate()).orphanedAt).toBeNull();
    expect(text(await h.start())).toContain("Question 1 / 2");
    expect(await nextDay(40)).toMatchObject({ present: 1, scheduled: 0, deleted: 0 });
  });

  it("does not happen when the new panel is certainly not posted", async () => {
    await orphan();
    on(/\/messages$/, () => new Response("", { status: 403 }));
    await post();
    expect((await gate()).orphanedAt).not.toBeNull();
    expect(text(await act("gate"))).toContain("Will be deleted");
  });

  it("by posting leaves a manual pause alone", async () => {
    await orphan();
    await act("pause");
    expect(await gate()).toMatchObject({ orphanedAt: null });
    await post();
    expect((await gate()).pausedAt).not.toBeNull();
    expect(text(await h.start())).toContain("quiz is paused");
  });

  it.each([
    ["an old panel that was not on record", async () => ({})],
    ["a panel recorded as deleted", async () => ({ id: (await rows("panels"))[0]!.message_id })],
  ])("happens when someone presses %s", async (_, message) => {
    await orphan();
    expect(text(await press(await message()))).toContain("Question 1 / 2");
    expect((await gate()).orphanedAt).toBeNull();
  });

  it("is not triggered by a private screen or a copy in another server", async () => {
    await orphan();
    await h.start();
    await press({ flags: 2 });
    await press({}, { guild: OTHER_GUILD });
    expect((await gate()).orphanedAt).not.toBeNull();
  });

  it("does not resume a paused gate when its old panel is pressed", async () => {
    await postAndDelete();
    await act("pause");
    expect(await rows("panels")).toMatchObject([{ missing_at: h.state.now.getTime() }]);
    gone.clear();
    expect(text(await press({ id: await lastPanel() }))).toContain("quiz is paused");
    expect(await rows("panels")).toMatchObject([{ missing_at: null }]);
    expect((await gate()).pausedAt).not.toBeNull();
  });

  it("can be done once from the gate's screen, until a new panel is lost", async () => {
    await orphan();
    expect(text(await act("cancel-cleanup"))).toContain("The deletion was canceled");
    expect(notices().at(-1)!.embed.title).toBe("Automatic gate deletion canceled");
    expect(text(await act("cancel-cleanup"))).toContain("No deletion is scheduled");
    expect(await nextDay(40)).toMatchObject({ scheduled: 0, deleted: 0 });
    await postAndDelete();
    expect(await nextDay()).toMatchObject({ scheduled: 1, notices: 1 });
  });

  it("can be made permanent by keeping the gate", async () => {
    await orphan();
    const kept = text(await act("keep"));
    expect(kept).toContain("Off (this gate is kept)");
    expect(kept).toContain("admin:allow-cleanup:");
    expect(await gate()).toMatchObject({ orphanedAt: null, keepWithoutPanels: true });
    await postAndDelete();
    expect(await nextDay()).toMatchObject({ missing: 1, scheduled: 0 });
    await act("allow-cleanup");
    expect(await check()).toMatchObject({ scheduled: 1 });
  });

  it("needs the permissions to manage the gate, in its own server", async () => {
    await orphan();
    const id = await h.gateId();
    h.state.respond = (url, method) => (/\/roles\/\d+$/.test(url) ? Response.json({ id: ROLE, managed: false, permissions: "8" }) : discord(url, method));
    for (const action of ["cancel-cleanup", "keep", "allow-cleanup"]) {
      for (const who of [{ permissions: "0" }, {}, { guild: OTHER_GUILD, permissions: "8" }]) {
        await h.admin(`admin:${action}:${id}`, { who });
        expect(await gate()).toMatchObject({ keepWithoutPanels: false });
        expect((await gate()).orphanedAt).not.toBeNull();
      }
    }
    // 危険なロールのゲートでも、管理者なら残せる
    await h.admin(`admin:keep:${id}`, { who: { permissions: "8" } });
    expect(await gate()).toMatchObject({ keepWithoutPanels: true, orphanedAt: null });
  });

  it("happens when the gate becomes a draft, but not when it is only edited", async () => {
    await orphan();
    const reserved = (await gate()).orphanedAt;
    await updateGate(h.db, await gate(), { cooldownSeconds: 60 }, h.state.now);
    expect((await gate()).orphanedAt).toEqual(reserved);
    await updateGate(h.db, await gate(), { rules: [] }, h.state.now);
    expect((await gate()).orphanedAt).toBeNull();
    expect(await check()).toMatchObject({ scheduled: 0 });
  });

  it("starts over with a full 30 days if the gate is resumed without panels", async () => {
    await orphan();
    await pauseGate(h.db, await gate(), h.state.now);
    h.advance(20 * DAY);
    await resumeGate(h.db, await gate());
    expect(await check()).toMatchObject({ scheduled: 1, deleted: 0 });
    expect(await nextDay(20)).toMatchObject({ deleted: 0 });
  });

  it("is refused through an old Resume button", async () => {
    await orphan();
    await act("resume");
    expect(h.state.requests.at(-1)!.init!.body).toContain("its start panels were deleted");
    expect((await gate()).orphanedAt).not.toBeNull();
  });
});

describe("while a deletion is scheduled", () => {
  it("members can finish an attempt they already started", async () => {
    await postAndDelete();
    h.advance(DAY);
    const attempt = await h.start();
    await check();
    expect((await gate()).orphanedAt).not.toBeNull();
    expect(text(await h.finish(attempt, true))).toContain("Passed");
    expect(h.grants()).toHaveLength(1);
  });

  it("shows the date in the list, the gate and the diagnosis", async () => {
    await orphan();
    const deletesAt = h.state.now.getTime() / 1000 + 30 * DAY;
    expect(text(await h.admin("admin:gates:0"))).toContain("Deletion scheduled");
    expect(text(await act("gate"))).toContain(`<t:${deletesAt}:F>`);
    expect(text(await h.admin("admin:diagnostics:0"))).toContain("gate will be deleted");
    const detail = text(await h.admin(`admin:diagnose:${await h.gateId()}:0`));
    expect(detail).toContain(`<t:${deletesAt}:F>`);
    expect(detail).not.toContain("No start panel is on record");
  });
});

describe("the run", () => {
  it("continues after a failed step, and logs no IDs", async () => {
    await postAndDelete();
    h.advance(DAY);
    const DB = {
      prepare: (sql: string) => {
        if (sql.startsWith('update "panels" set "checked_at"')) throw new Error("D1 is down");
        return h.d1.prepare(sql);
      },
      batch: h.d1.batch.bind(h.d1),
    } as unknown as D1Database;
    await expect(worker.scheduled({ scheduledTime: 0, cron: PANEL_CHECK_CRON, noRetry: () => {} }, { ...h.env, DB })).rejects.toThrow("Panel check failed: check");
    expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({ failed: ["check"], scheduled: 0 });
    await check();
    const logged = JSON.stringify([log.mock.calls, errorLog.mock.calls]);
    for (const secret of [GUILD, CHANNEL, USER, await h.gateId()]) expect(logged).not.toContain(secret);
  });

  it("forgets deleted panels that led to nothing after 30 days", async () => {
    await postAndDelete();
    await post();
    await nextDay();
    expect(await rows("panels")).toHaveLength(2);
    await nextDay(30);
    expect(await rows("panels")).toHaveLength(1);
  });

  it("is safe to repeat", async () => {
    await orphan();
    const before = await gate();
    await reconcileOrphans(h.db, new Date(h.state.now.getTime() + 1000));
    expect(await gate()).toEqual(before);
  });
});
