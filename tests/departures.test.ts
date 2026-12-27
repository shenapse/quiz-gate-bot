import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GUILD_CHECK_CRON, MAX_LIST_REQUESTS, MAX_LOOKUPS, MAX_PURGED_SESSIONS, MAX_PURGES, MAX_REQUESTS } from "../src/handlers/guild-checks";
import worker from "../src/index";
import { cancelDeparture, claimDepartures, DEPARTURE_DAYS, purgeGuild, scheduleDepartures } from "../src/services/departures";
import { createHarness, defaultRespond, GUILD, OTHER_GUILD, question, type Harness } from "./helpers";

let h: Harness;
const log = vi.spyOn(console, "log").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});
const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.dispose());

const DAY = 24 * 60 * 60;
/** Bot が参加しているサーバー */
let joined: string[];
const unknownGuild = () => Response.json({ message: "Unknown Guild", code: 10004 }, { status: 404 });
const missingAccess = () => Response.json({ message: "Missing Access", code: 50001 }, { status: 403 });
const isList = (url: string) => url.includes("/users/@me/guilds");
const isLookup = (url: string) => /\/guilds\/\d+$/.test(url);
const discord = (url: string, method = "GET"): Response => {
  if (url.endsWith("/applications/@me")) return Response.json({ id: "1", verify_key: h.env.DISCORD_PUBLIC_KEY });
  if (isList(url)) {
    const after = BigInt(new URL(url).searchParams.get("after")!);
    const page = joined.map(BigInt).filter((id) => id > after).sort((a, b) => (a < b ? -1 : 1)).slice(0, 200);
    return Response.json(page.map((id) => ({ id: String(id) })));
  }
  if (isLookup(url)) {
    const id = url.split("/").at(-1)!;
    return joined.includes(id) ? Response.json({ id }) : unknownGuild();
  }
  return defaultRespond(url, method);
};
const on = (match: (url: string) => boolean, respond: (url: string) => Response | Promise<Response>) => {
  h.state.respond = (url, method) => (match(url) ? respond(url) : discord(url, method));
};

const rows = async (table: string) => (await h.d1.prepare(`SELECT * FROM ${table}`).all<Record<string, any>>()).results;
const tables = async () =>
  (await h.d1.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf%' ESCAPE '\\'").all<{ name: string }>()).results.map(({ name }) => name);
const snapshot = async () => Object.fromEntries(await Promise.all((await tables()).map(async (t) => [t, await rows(t)] as const)));
const dataOf = async () => {
  const { guild_departures: _, ...data } = await snapshot();
  return data;
};
const reservation = async (guild = GUILD): Promise<number | null> =>
  (await rows("guild_departures")).find((row) => row.guild_id === guild)?.departed_at ?? null;

/** すべてのテナントの表に1件ずつ入れる */
const seedGuild = async (guild: string) => {
  await h.seed([question("own", "own")], { slug: `own-${guild}`, guildId: guild });
  const run = (sql: string) => h.d1.prepare(sql.replaceAll("$g", guild));
  await h.d1.batch([
    run("INSERT INTO gates (id, guild_id, slug, title, role_id, rules_json, created_at, updated_at) VALUES ('g$g', '$g', 'g', 'Gate', '1', '[]', 1, 1)"),
    run("INSERT INTO quiz_sessions (id, guild_id, user_id, gate_id, questions_snapshot_json, answers_json, total, started_at) VALUES ('s$g', '$g', '1', 'g$g', '[]', '[]', 1, 1)"),
    run("INSERT INTO quiz_sessions (id, guild_id, user_id, is_preview, questions_snapshot_json, answers_json, total, started_at) VALUES ('p$g', '$g', '1', 1, '[]', '[]', 1, 1)"),
    run("INSERT INTO panel_posts (gate_id, channel_id, claimed_at, unrecorded) VALUES ('g$g', '1', 1, 1)"),
    run("INSERT INTO panels (message_id, channel_id, guild_id, gate_id) VALUES ('m$g', '1', '$g', 'g$g')"),
    // 削除済みのゲートのパネル
    run("INSERT INTO panels (message_id, channel_id, guild_id, gate_id) VALUES ('old$g', '1', '$g', 'deleted')"),
    run("INSERT INTO pack_confirmations (id, guild_id, user_id, pack_id, pack_revision, breaking_gates_json, created_at) VALUES ('c$g', '$g', '1', 'p', 1, '[]', 1)"),
    run("INSERT INTO guild_settings (guild_id, log_channel_id, updated_at) VALUES ('$g', '1', 1)"),
    run("INSERT INTO alert_mentions (guild_id, key, mentioned_at) VALUES ('$g', 'k', 1)"),
  ]);
};

beforeEach(async () => {
  await h.reset();
  joined = [OTHER_GUILD];
  h.state.respond = discord;
  await h.seed([question("1"), question("2")]);
  await seedGuild(GUILD);
  await seedGuild(OTHER_GUILD);
  log.mockClear();
  warn.mockClear();
});

const check = async () => {
  h.state.requests = [];
  await h.checkGuilds();
  return JSON.parse(log.mock.calls.at(-1)![0]);
};
const later = (days: number) => {
  h.advance(days * DAY);
  return check();
};
/** 予約して、猶予が過ぎた状態にする */
const overdue = async () => {
  expect(await check()).toMatchObject({ scheduled: 1 });
  h.advance(DEPARTURE_DAYS * DAY);
};

it("runs on its own schedule", async () => {
  await expect(
    worker.scheduled({ scheduledTime: 0, cron: GUILD_CHECK_CRON, noRetry: () => {} }, { ...h.env, DISCORD_BOT_TOKEN: "", DB: null as never }),
  ).rejects.toThrow("Guild check failed");
});

describe("grace period", () => {
  it("deletes everything of a departed server after 30 days, and nothing else", async () => {
    const before = await dataOf();
    // 表を追加したときに、このテストと整理の対象に加え忘れないようにする
    for (const [table, list] of Object.entries(before)) expect(list.length, table).toBeGreaterThan(0);

    expect(await check()).toMatchObject({ guilds: 1, scheduled: 1, purged: 0 });
    expect(await reservation()).toBe(h.state.now.getTime());
    expect(await reservation(OTHER_GUILD)).toBeNull();

    h.advance(DEPARTURE_DAYS * DAY - 1);
    expect(await check()).toMatchObject({ scheduled: 0, purged: 0 });
    // 猶予の間は個別に照会しない
    expect(h.state.requests.filter((r) => isLookup(r.url))).toHaveLength(0);
    expect(await dataOf()).toEqual(before);

    h.advance(1);
    expect(await check()).toMatchObject({ purged: 1 });
    const after = await snapshot();
    for (const [table, list] of Object.entries(after)) {
      expect(JSON.stringify(list), table).not.toContain(GUILD);
      if (table === "guild_departures" || table === "questions") continue;
      expect(list, table).toEqual(before[table]!.filter((row) => !JSON.stringify(row).includes(GUILD)));
    }
    // 組み込みの2問と、ほかのサーバーの1問
    expect(after.questions).toHaveLength(3);
    expect(after.guild_departures).toEqual([]);
    expect(await later(1)).toMatchObject({ scheduled: 0, purged: 0 });
  });

  it("handles leaving every server", async () => {
    joined = [];
    expect(await check()).toMatchObject({ guilds: 0, scheduled: 2 });
    expect(h.state.requests.filter((r) => isList(r.url))).toHaveLength(2);
    expect(await later(DEPARTURE_DAYS)).toMatchObject({ purged: 2 });
    expect(await rows("gates")).toEqual([]);
    expect((await rows("quiz_packs")).map((p) => p.guild_id)).toEqual([null]);
    expect(await rows("questions")).toHaveLength(2);
  });

  it("starts over when the bot rejoins and leaves again", async () => {
    await check();
    joined.push(GUILD);
    expect(await later(29)).toMatchObject({ canceled: 1 });
    expect(await rows("guild_departures")).toEqual([]);
    joined = [OTHER_GUILD];
    expect(await later(2)).toMatchObject({ scheduled: 1, purged: 0 });
    expect(await later(29)).toMatchObject({ purged: 0 });
    expect(await later(1)).toMatchObject({ purged: 1 });
  });

  it("keeps everything when the bot is back by the final check", async () => {
    await overdue();
    const before = await dataOf();
    joined.push(GUILD);
    expect(await check()).toMatchObject({ canceled: 1, purged: 0 });
    expect(await dataOf()).toEqual(before);
  });

  it("finds servers that only have data in a single table", async () => {
    for (const table of ["gates", "panels", "quiz_packs", "pack_confirmations", "guild_settings", "alert_mentions", "quiz_sessions"]) {
      await h.reset();
      h.state.respond = discord;
      await seedGuild(GUILD);
      for (const other of ["quiz_sessions", "gates", "panels", "quiz_packs", "pack_confirmations", "guild_settings", "alert_mentions"]) {
        if (other !== table) await h.d1.exec(`DELETE FROM ${other}`);
      }
      // ゲートとともに消えた受験の代わりに、ゲートのない試し解きだけを残す
      if (table === "quiz_sessions") await h.d1.exec(`INSERT INTO quiz_sessions (id, guild_id, user_id, is_preview, questions_snapshot_json, answers_json, total, started_at) VALUES ('only', '${GUILD}', '1', 1, '[]', '[]', 1, 1)`);
      expect(await check(), table).toMatchObject({ scheduled: 1 });
    }
  });

  it("forgets a server whose data is already gone", async () => {
    await check();
    for (const table of ["gates", "quiz_sessions", "panels", "quiz_packs", "pack_confirmations", "guild_settings", "alert_mentions"]) {
      await h.d1.exec(`DELETE FROM ${table} WHERE guild_id = '${GUILD}'`);
    }
    await check();
    expect(await rows("guild_departures")).toEqual([]);
  });
});

describe("never treats an uncertain answer as a departure", () => {
  const listed = (...ids: unknown[]) => () => Response.json(ids.map((id) => ({ id })));
  const failures: [string, (url: string) => boolean, (url: string) => Response | Promise<Response>][] = [
    ["another bot's token", (url) => url.endsWith("/applications/@me"), () => Response.json({ verify_key: "a".repeat(64) })],
    ["an application without a key", (url) => url.endsWith("/applications/@me"), () => Response.json({})],
    ["an invalid token", (url) => url.endsWith("/applications/@me"), () => new Response("{}", { status: 401 })],
    ...[401, 403, 404, 429, 500, 503].map((status): [string, typeof isList, () => Response] => [`HTTP ${status} for the list`, isList, () => Response.json({ code: 10004 }, { status })]),
    ["a network failure", isList, () => Promise.reject(new Error("offline"))],
    ["a list that is not an array", isList, () => Response.json({ guilds: [] })],
    ["a list that is not JSON", isList, () => new Response("<html>")],
    ["an entry without an ID", isList, listed(OTHER_GUILD, undefined)],
    ["a null entry", isList, () => Response.json([null])],
    ["the same server twice in a page", isList, (url) => (url.endsWith("after=0") ? listed("5", "4", "5")() : Response.json([]))],
    ["a page that goes back", isList, (url) => (url.endsWith("after=0") ? listed("5", "9")() : url.endsWith("after=9") ? listed("12", "7")() : Response.json([]))],
    ["a repeated page", isList, listed(OTHER_GUILD)],
    ["a failure on a later page", isList, (url) => (url.endsWith("after=0") ? discord(url) : new Response("{}", { status: 500 }))],
    ["an oversized page", isList, () => Response.json(Array.from({ length: 201 }, (_, i) => ({ id: String(i + 1) })))],
  ];
  it.each(failures)("%s", async (_, match, respond) => {
    const before = await dataOf();
    on(match, respond);
    await expect(h.checkGuilds()).rejects.toThrow("Guild check failed");
    expect(await rows("guild_departures")).toEqual([]);

    h.state.respond = discord;
    await overdue();
    const reservedAt = await reservation();
    on(match, respond);
    await expect(h.checkGuilds()).rejects.toThrow("Guild check failed");
    expect(await dataOf()).toEqual(before);
    expect(await reservation()).toBe(reservedAt);
  });

  it("an empty first answer that is not repeated", async () => {
    let calls = 0;
    on(isList, (url) => (++calls === 1 ? Response.json([]) : discord(url)));
    await expect(h.checkGuilds()).rejects.toThrow("inconsistent");
    expect(await rows("guild_departures")).toEqual([]);
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["a 403 without a code", () => new Response("Forbidden", { status: 403 })],
    ["a 403 for missing permissions", () => Response.json({ code: 50013 }, { status: 403 })],
    ["a 403 with a code of another type", () => Response.json({ code: "50001" }, { status: 403 })],
    ["a missing-access code with another status", () => Response.json({ code: 50001 }, { status: 404 })],
    ["a 404 without a code", () => new Response("Not Found", { status: 404 })],
    ["a 404 with another code", () => Response.json({ code: 0 }, { status: 404 })],
    ["an unknown-guild code with another status", () => Response.json({ code: 10004 }, { status: 400 })],
    ["another server", () => Response.json({ id: "9" })],
    ["429", () => new Response("{}", { status: 429 })],
    ["500", () => new Response("{}", { status: 500 })],
    ["a network failure", () => Promise.reject(new Error("offline"))],
  ])("%s for the individual lookup", async (_, respond) => {
    const before = await dataOf();
    on(isLookup, respond);
    expect(await check()).toMatchObject({ scheduled: 0, unknown: 1 });
    expect(await reservation()).toBeNull();
    // サーバーの ID をログに残さない
    expect(JSON.stringify([...log.mock.calls, ...warn.mock.calls])).not.toContain(GUILD);

    h.state.respond = discord;
    await overdue();
    const reservedAt = await reservation();
    on(isLookup, respond);
    expect(await check()).toMatchObject({ purged: 0, unknown: 1 });
    expect(await dataOf()).toEqual(before);
    // 予約は残り、確認できるようになってから削除する
    expect(await reservation()).toBe(reservedAt);
    h.state.respond = discord;
    expect(await check()).toMatchObject({ purged: 1 });
  });

  it("a list that omits a server the bot is still in", async () => {
    await overdue();
    // 別のサーバーが一覧から抜けていれば、退出を確認し直せたサーバーも削除しない
    on(isList, () => Response.json([]));
    expect(await check()).toMatchObject({ unlisted: 1, scheduled: 0, purged: 0 });
    expect(await rows("gates")).toHaveLength(2);
  });
});

it("cancels reservations from the pages it could read, even if the list is incomplete", async () => {
  await overdue();
  joined.push(GUILD);
  on(isList, (url) => (url.endsWith("after=0") ? discord(url) : new Response("{}", { status: 500 })));
  await expect(h.checkGuilds()).rejects.toThrow("incomplete");
  expect(await reservation()).toBeNull();
});

it("reads every page, and continues after a short one", async () => {
  joined = [...Array.from({ length: 399 }, (_, i) => String(i + 1)), GUILD, OTHER_GUILD];
  // 途中のページだけ、件数が少ない
  on(isList, async (url) => (url.endsWith("after=200") ? Response.json(((await discord(url).json()) as object[]).slice(0, 50)) : discord(url)));
  expect(await check()).toMatchObject({ guilds: 401, scheduled: 0 });
  expect(await rows("guild_departures")).toEqual([]);
});

it("does not depend on the order within a page", async () => {
  joined = [...Array.from({ length: 399 }, (_, i) => String(i + 1)), GUILD, OTHER_GUILD];
  on(isList, async (url) => Response.json(((await discord(url).json()) as object[]).reverse()));
  expect(await check()).toMatchObject({ guilds: 401, scheduled: 0 });
  expect(h.state.requests.filter((r) => isList(r.url)).map((r) => new URL(r.url).searchParams.get("after"))).toEqual(["0", "200", GUILD, OTHER_GUILD]);
});

describe("Missing Access for the individual lookup", () => {
  /** 個別の照会は「Missing Access」。照会の後の一覧だけ、`second` が答える */
  const inaccessible = (second: (url: string) => Response | Promise<Response> = discord) => {
    let lookedUp = false;
    h.state.respond = (url, method) => {
      if (isLookup(url)) {
        lookedUp = true;
        return url.endsWith(`/${GUILD}`) ? missingAccess() : discord(url, method);
      }
      return lookedUp && isList(url) ? second(url) : discord(url, method);
    };
  };

  it("reserves and deletes only after a second complete list agrees", async () => {
    inaccessible();
    expect(await check()).toMatchObject({ scheduled: 1, unknown: 0 });
    // アプリの確認、一覧2ページ、照会、一覧2ページ
    expect(h.state.requests.map((r) => (isList(r.url) ? "list" : isLookup(r.url) ? "lookup" : "app"))).toEqual(["app", "list", "list", "lookup", "list", "list"]);
    inaccessible();
    expect(await later(DEPARTURE_DAYS - 1)).toMatchObject({ purged: 0 });
    inaccessible();
    expect(await later(1)).toMatchObject({ purged: 1, unknown: 0 });
    expect((await rows("gates")).map((g) => g.guild_id)).toEqual([OTHER_GUILD]);
  });

  it("works when the bot left every server", async () => {
    joined = [];
    on(isLookup, missingAccess);
    expect(await check()).toMatchObject({ guilds: 0, scheduled: 2 });
    expect(h.state.requests.filter((r) => isList(r.url))).toHaveLength(4);
    expect(await later(DEPARTURE_DAYS)).toMatchObject({ purged: 2 });
  });

  const extra = "5";
  it.each<[string, (url: string) => Response | Promise<Response>]>([
    ["fails", () => new Response("{}", { status: 500 })],
    ["is denied", missingAccess],
    ["fails on a later page", (url) => (url.endsWith("after=0") ? discord(url) : new Response("{}", { status: 500 }))],
    ["is invalid", () => Response.json([null])],
    ["is empty", () => Response.json([])],
    ["never ends", (url) => Response.json([{ id: url.endsWith("after=0") ? OTHER_GUILD : String(BigInt(new URL(url).searchParams.get("after")!) + 1n) }])],
    ["has another server", (url) => (url.endsWith("after=0") ? Response.json([{ id: OTHER_GUILD }, { id: extra }]) : Response.json([]))],
    ["has a different server of the same count", (url) => (url.endsWith("after=0") ? Response.json([{ id: extra }]) : Response.json([]))],
  ])("does nothing if the second list %s", async (_, second) => {
    const before = await dataOf();
    inaccessible(second);
    expect(await check()).toMatchObject({ scheduled: 0, unknown: 1 });
    expect(h.state.requests.length).toBeLessThanOrEqual(MAX_REQUESTS);
    expect(await reservation()).toBeNull();

    h.state.respond = discord;
    await overdue();
    const reservedAt = await reservation();
    inaccessible(second);
    expect(await check()).toMatchObject({ purged: 0, purgedSessions: 0, unknown: 1 });
    expect(h.state.requests.length).toBeLessThanOrEqual(MAX_REQUESTS);
    expect(await dataOf()).toEqual(before);
    expect(await reservation()).toBe(reservedAt);
    expect(JSON.stringify([...log.mock.calls, ...warn.mock.calls])).not.toContain(GUILD);

    inaccessible();
    expect(await check()).toMatchObject({ purged: 1 });
  });

  it.each([
    ["complete", false],
    ["incomplete", true],
  ])("cancels the reservation if the second list, %s, has the server", async (_, broken) => {
    await overdue();
    const before = await dataOf();
    inaccessible((url) => {
      if (!joined.includes(GUILD)) joined.push(GUILD);
      return broken && !url.endsWith("after=0") ? new Response("{}", { status: 500 }) : discord(url);
    });
    expect(await check()).toMatchObject({ canceled: 1, unlisted: 1, purged: 0 });
    expect(await reservation()).toBeNull();
    expect(await dataOf()).toEqual(before);
  });

  it("keeps the data when a signed action arrives during the second list", async () => {
    await overdue();
    const before = await dataOf();
    inaccessible(async (url) => {
      await cancelDeparture(h.db, GUILD);
      return discord(url);
    });
    expect(await check()).toMatchObject({ purged: 0 });
    expect(await dataOf()).toEqual(before);
  });

  it("does not hold back servers that Discord reported as unknown when the second list is incomplete", async () => {
    await h.d1.exec("INSERT INTO guild_settings (guild_id, updated_at) VALUES ('1000', 1)");
    inaccessible(() => new Response("{}", { status: 500 }));
    expect(await check()).toMatchObject({ scheduled: 1, unknown: 1 });
    expect(await reservation("1000")).not.toBeNull();
    expect(await reservation()).toBeNull();
  });

  it("trusts no list if the two differ, even for servers that Discord reported as unknown", async () => {
    await h.d1.exec("INSERT INTO guild_settings (guild_id, updated_at) VALUES ('1000', 1)");
    inaccessible(() => Response.json([]));
    expect(await check()).toMatchObject({ scheduled: 0, unknown: 1 });
    expect(await reservation("1000")).toBeNull();
  });

  it("still makes progress at the largest supported number of servers", async () => {
    joined = [...Array.from({ length: 3199 }, (_, i) => String(i + 1)), OTHER_GUILD];
    const left = Array.from({ length: 5 }, (_, i) => String(10_000 + i));
    await h.d1.batch(left.map((id) => h.d1.prepare("INSERT INTO guild_settings (guild_id, updated_at) VALUES (?, 1)").bind(id)));
    on(isLookup, missingAccess);
    expect(await check()).toMatchObject({ guilds: 3200, scheduled: 3, skipped: 3, unknown: 0 });
    expect(h.state.requests).toHaveLength(MAX_REQUESTS);
    expect(await later(0.25)).toMatchObject({ scheduled: 3, skipped: 0 });
  });
});

describe("concurrent operations", () => {
  it("keeps the data when a signed action arrives between the final lookup and the deletion", async () => {
    await overdue();
    const before = await dataOf();
    on(isLookup, async () => {
      await h.post(JSON.stringify({ type: 2, guild_id: GUILD, token: "t", application_id: "app", data: { type: 1, name: "setup" }, member: { user: { id: "1" }, roles: [], permissions: "32" } }));
      return unknownGuild();
    });
    expect(await check()).toMatchObject({ purged: 0 });
    expect(await dataOf()).toEqual(before);
    expect(await reservation()).toBeNull();
    // 猶予は最初から数え直す
    h.state.respond = discord;
    expect(await check()).toMatchObject({ scheduled: 1 });
    expect(await later(29)).toMatchObject({ purged: 0 });
  });

  it("does not reserve when an action arrives during the first lookup", async () => {
    on(isLookup, async () => {
      await cancelDeparture(h.db, GUILD);
      return unknownGuild();
    });
    expect(await check()).toMatchObject({ scheduled: 0 });
    expect(await reservation()).toBeNull();
  });

  it("ignores unsigned requests, and actions in other servers", async () => {
    await check();
    const body = (guild: string) => JSON.stringify({ type: 2, guild_id: guild, token: "t", application_id: "app", data: { type: 1, name: "setup" }, member: { user: { id: "1" }, roles: [], permissions: "32" } });
    expect((await h.post(body(GUILD), { "X-Signature-Ed25519": "0".repeat(128) })).status).toBe(401);
    await h.post(body(OTHER_GUILD));
    expect(await reservation()).not.toBeNull();
    await h.post(body(GUILD));
    expect(await reservation()).toBeNull();
  });

  it("does not run an action whose reservation could not be canceled", async () => {
    await overdue();
    const DB = { ...h.env.DB, prepare: () => { throw new Error("D1 is down"); } } as unknown as D1Database;
    const { DB: original } = h.env;
    h.env.DB = DB;
    try {
      const reply = await h.setup();
      expect(reply.data.content).toContain("Something went wrong");
    } finally {
      h.env.DB = original;
    }
  });

  it("does not delete with a reservation that was replaced by a newer one", async () => {
    await overdue();
    const [departure] = await claimDepartures(h.db, [OTHER_GUILD], h.state.now, 10);
    expect(departure!.guildId).toBe(GUILD);
    const before = await dataOf();
    // 並行する実行が再参加を見つけた後に、また退出した
    await cancelDeparture(h.db, GUILD);
    expect(await purgeGuild(h.db, departure!, h.state.now, 10)).toEqual({ sessions: 0, done: false });
    const [again] = await claimDepartures(h.db, [OTHER_GUILD], h.state.now, 10);
    await scheduleDepartures(h.db, [GUILD], again!.checkedAt, h.state.now);
    expect(await purgeGuild(h.db, departure!, h.state.now, 10)).toEqual({ sessions: 0, done: false });
    expect(await purgeGuild(h.db, { ...departure!, departedAt: h.state.now }, h.state.now, 10)).toEqual({ sessions: 0, done: false });
    expect(await dataOf()).toEqual(before);
  });

  it("does not act on a lookup that is too old", async () => {
    await overdue();
    on(isLookup, () => {
      h.advance(61);
      return unknownGuild();
    });
    expect(await check()).toMatchObject({ purged: 0, purgedSessions: 0 });
    expect(await rows("gates")).toHaveLength(2);
  });

  it("gives the same result when two runs overlap", async () => {
    await Promise.all([h.checkGuilds(), h.checkGuilds()]);
    expect(await reservation()).toBe(h.state.now.getTime());
    h.advance(DEPARTURE_DAYS * DAY);
    await Promise.all([h.checkGuilds(), h.checkGuilds()]);
    expect((await rows("gates")).map((g) => g.guild_id)).toEqual([OTHER_GUILD]);
  });
});

describe("limits", () => {
  const addAttempts = (count: number) =>
    h.d1
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
        INSERT INTO quiz_sessions (id, guild_id, user_id, gate_id, status, questions_snapshot_json, answers_json, total, started_at, finished_at)
        SELECT 'n' || i, '${GUILD}', i, 'g${GUILD}', 'failed', '[]', '[]', 1, 1, 1 FROM n`,
      )
      .bind(count)
      .run();

  it("deletes many attempts over several runs, before the settings", async () => {
    await addAttempts(MAX_PURGED_SESSIONS + 5);
    await overdue();
    expect(await check()).toMatchObject({ purged: 0, purgedSessions: MAX_PURGED_SESSIONS });
    expect(await rows("gates")).toHaveLength(2);
    expect(await rows("guild_settings")).toHaveLength(2);
    expect(await check()).toMatchObject({ purged: 1, purgedSessions: 7 });
    expect((await rows("quiz_sessions")).map((s) => s.guild_id)).toEqual([OTHER_GUILD, OTHER_GUILD]);
  });

  it("stops deleting attempts if the bot rejoins between runs", async () => {
    await addAttempts(MAX_PURGED_SESSIONS + 5);
    await overdue();
    await check();
    joined.push(GUILD);
    expect(await check()).toMatchObject({ canceled: 1, purgedSessions: 0 });
    expect((await rows("quiz_sessions")).filter((s) => s.guild_id === GUILD)).toHaveLength(7);
  });

  it("takes turns between many servers, within the request limit", async () => {
    const extra = Array.from({ length: MAX_LOOKUPS + 3 }, (_, i) => String(1000 + i));
    await h.d1.batch(extra.map((id) => h.d1.prepare("INSERT INTO guild_settings (guild_id, updated_at) VALUES (?, 1)").bind(id)));
    // 確かめられないサーバーが先頭にあっても、ほかを妨げない
    on((url) => url.endsWith("/guilds/1000"), () => new Response("{}", { status: 500 }));
    for (let i = 0; i < 5; i++) await later(0.25);
    const reserved = (await rows("guild_departures")).filter((row) => row.departed_at);
    expect(reserved.map((row) => row.guild_id).sort()).toEqual([GUILD, ...extra.slice(1)].sort());

    h.advance(DEPARTURE_DAYS * DAY);
    on((url) => url.endsWith("/guilds/1000"), () => Response.json({ code: 50013 }, { status: 403 }));
    let purged = 0;
    for (let i = 0; i < 8; i++) {
      const result = await later(0.25);
      expect(result.purged).toBeLessThanOrEqual(MAX_PURGES);
      expect(h.state.requests.length).toBeLessThanOrEqual(MAX_REQUESTS);
      purged += result.purged;
    }
    expect(purged).toBe(reserved.length);
    expect((await rows("guild_settings")).map((s) => s.guild_id).sort()).toEqual(["1000", OTHER_GUILD].sort());
  });

  it("treats a list longer than the request limit as incomplete", async () => {
    // 参加しているサーバーが一覧の上限を超える
    on(isList, (url) => {
      const after = Number(new URL(url).searchParams.get("after"));
      return Response.json(Array.from({ length: 200 }, (_, i) => ({ id: String(after + i + 1) })));
    });
    await expect(h.checkGuilds()).rejects.toThrow("incomplete");
    expect(h.state.requests).toHaveLength(MAX_LIST_REQUESTS);
    expect(await rows("guild_departures")).toEqual([]);
  });
});
