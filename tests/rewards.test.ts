import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnoseRoles } from "../src/discord/role-diagnosis";
import { createGate, updateGate, type GateChanges } from "../src/services/gates";
import { BOT_ROLE, createHarness, defaultRespond, GUILD, question, ROLE, rules, USER, type Harness } from "./helpers";

const [A, B, C, X, Y] = [ROLE, "300000000000000002", "300000000000000003", "300000000000000004", "300000000000000005"];
const OTHER = "300000000000000006";
const LOG = "400000000000000001";
const ERRORS = "400000000000000002";
const ADMIN = { permissions: "8" };

let h: Harness;
/** サーバーのロールと、本人が持っているロール。付与と解除を反映する */
let guild: Map<string, any>;
let held: Set<string>;
/** 付与と解除の応答を差し替える。undefined なら成功させる */
let onChange: (method: string, roleId: string) => Response | undefined | Promise<Response | undefined>;
let onRequest: (url: string, method: string) => void | Promise<void>;

const role = (id: string, extra = {}) => ({ id, position: 1, managed: false, permissions: "0", ...extra });
const text = (message: any): string => JSON.stringify(message.data);
const who = () => ({ roles: [...held] });
const error = (status: number, code = 0) => Response.json({ code }, { status, headers: { "Retry-After": "0" } });
const sessions = async () =>
  (await h.d1.prepare("SELECT * FROM quiz_sessions ORDER BY started_at, rowid").all<Record<string, any>>()).results;
const last = async () => (await sessions()).at(-1)!;
const progress = async () => JSON.parse((await last()).role_progress_json);
const gateRow = () => h.d1.prepare("SELECT * FROM gates").first<Record<string, any>>();
/** 送信した付与（+）と解除（-） */
const changes = () =>
  h.state.requests
    .filter((r) => /\/members\/\d+\/roles\/\d+$/.test(r.url))
    .map((r) => `${r.method === "PUT" ? "+" : "-"}${names.get(r.url.split("/").at(-1)!)}`);
const names = new Map(Object.entries({ A, B, C, X, Y }).map(([name, id]) => [id, name]));
const posts = (channel: string) =>
  h.state.requests.filter((r) => r.method === "POST" && r.url.includes(`/channels/${channel}/`)).map((r) => JSON.parse(r.init!.body as string));
const setGate = (values: GateChanges) => h.createGate(values);
const pass = async () => h.finish(await h.start(who()), true, who());
const start = () => h.start(who());
const retry = async () => h.click(`quiz:grant:${(await last()).id}`, who());
const clear = () => (h.state.requests = []);
const TARGETS = { roleId: A, extraRoleIds: [B], removeRoleIds: [X] };

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h = await createHarness();
});
afterAll(() => h.dispose());
beforeEach(async () => {
  await h.reset();
  guild = new Map([A, B, C, X, Y, OTHER].map((id) => [id, role(id)]));
  held = new Set([X, OTHER]);
  onChange = () => undefined;
  onRequest = () => {};
  h.state.respond = async (url, method) => {
    await onRequest(url, method);
    const change = /\/members\/(\d+)\/roles\/(\d+)$/.exec(url);
    if (change) {
      const failed = await onChange(method, change[2]!);
      if (failed) return failed;
      if (method === "PUT") held.add(change[2]!);
      else held.delete(change[2]!);
      return new Response(null, { status: 204 });
    }
    if (url.endsWith(`/members/${USER}`)) return Response.json({ roles: [...held] });
    const one = /\/guilds\/\d+\/roles\/(\d+)$/.exec(url)?.[1];
    if (one) return guild.has(one) ? Response.json(guild.get(one)) : error(404, 10011);
    if (/\/guilds\/\d+\/roles$/.test(url)) {
      return Response.json([role(GUILD, { position: 0 }), ...guild.values(), role(BOT_ROLE, { position: 9, managed: true, permissions: "268435456" })]);
    }
    return defaultRespond(url);
  };
  await h.seed([question("1"), question("2")]);
  await setGate(TARGETS);
});

describe("giving and removing roles", () => {
  it("gives every role, confirms them, then removes only the chosen old role", async () => {
    let confirmed: string[] | null = null;
    onRequest = (url, method) => {
      if (method === "GET" && url.endsWith(`/members/${USER}`)) confirmed = changes();
    };
    const result = text(await pass());
    expect(changes()).toEqual(["+A", "+B", "-X"]);
    expect(confirmed).toEqual(["+A", "+B"]);
    expect([...held].sort()).toEqual([A, B, OTHER].sort());
    expect(result).toContain(`You have been given <@&${A}>, <@&${B}>`);
    expect(result).toContain(`Removed: <@&${X}>`);
    expect(await last()).toMatchObject({ grant_status: "granted", grant_claimed_at: null });
    expect(await progress()).toEqual({ [A]: "granted", [B]: "granted", [X]: "removed" });
    // メンバーのロールをまとめて書き換えることはない
    expect(h.state.requests.some((r) => r.method === "PATCH" && r.url.includes("/members/"))).toBe(false);
  });

  it("does not touch roles the member already has or lacks", async () => {
    held = new Set([A]);
    const result = text(await pass());
    expect(changes()).toEqual(["+B"]);
    expect(result).toContain(`You already had <@&${A}>`);
    expect(await progress()).toEqual({ [A]: "held", [B]: "granted", [X]: "absent" });
  });

  it("changes nothing for failed attempts, previews and for-fun quizzes", async () => {
    await h.finish(await start(), false, who());
    const id = await h.gateId();
    expect(text(await h.finish(await h.admin(`admin:preview:${id}`, { who: ADMIN }), true, ADMIN))).toContain("no role is granted or removed");
    held = new Set([A, B]);
    const fun = await start();
    expect(text(fun)).toContain("play it for fun");
    await h.finish(fun, true, who());
    expect(changes()).toEqual([]);
  });

  it("removes the old role from someone who has every new role only after a real pass", async () => {
    held = new Set([A, B, X]);
    const message = await start();
    expect(text(message)).toContain(`If you pass this quiz, <@&${X}> will be removed`);
    expect(changes()).toEqual([]);
    await h.finish(message, false, who());
    expect(held.has(X)).toBe(true);
    h.advance(600);
    await pass();
    expect(changes()).toEqual(["-X"]);

    // 外した後に付け直されたロールは、使い終えた合格では外さない
    held.add(X);
    clear();
    await retry();
    h.advance(1);
    expect(text(await start())).toContain("Question 1 / 2");
    expect(changes()).toEqual([]);
  });

  it("can remove the role that was required to take the quiz", async () => {
    await setGate({ requiredRoleId: X, removeRoleIds: [X, Y] });
    held.add(Y);
    onChange = (_, id) => (id === Y ? error(403, 50013) : undefined);
    expect(text(await pass())).toContain(`Not removed yet: <@&${Y}>`);
    expect(held.has(X)).toBe(false);
    // 必要なロールを失った後も、残りの解除を続けられる
    onChange = () => undefined;
    clear();
    expect(text(await start())).toContain("Removed");
    expect(changes()).toEqual(["-Y"]);
    const again = text(await start());
    expect(again).toContain("don't need to take this quiz again");
    expect(again).not.toContain("You need the");
  });

  it("never removes a role when the required role is lost before every role was given", async () => {
    await setGate({ requiredRoleId: X });
    onChange = (_, id) => (id === B ? error(403, 50013) : undefined);
    await pass();
    held.delete(X);
    onChange = () => undefined;
    clear();
    expect(text(await start())).toContain(`You need the <@&${X}> role`);
    expect(changes()).toEqual([]);
  });
});

describe("partial failures", () => {
  const failB = () => (onChange = (_, id) => (id === B ? error(403, 50013) : undefined));

  it("keeps what is done, continues past a failed role and retries only the rest", async () => {
    await setGate({ extraRoleIds: [B, C] });
    failB();
    const result = await pass();
    expect(changes()).toEqual(["+A", "+B", "+C"]);
    for (const part of [`Given: <@&${A}>, <@&${C}>`, `Not given yet: <@&${B}>`, `Not removed yet: <@&${X}>`, "Finish my roles"]) {
      expect(text(result)).toContain(part);
    }
    expect(held.has(X)).toBe(true);
    expect(await last()).toMatchObject({ grant_status: "pending", grant_claimed_at: null });
    expect(await progress()).toEqual({ [A]: "granted", [B]: "failed", [C]: "granted" });

    onChange = () => undefined;
    clear();
    expect(text(await retry())).toContain("You have been given");
    expect(changes()).toEqual(["+B", "-X"]);
  });

  it("retries a failed removal without giving the roles again", async () => {
    await setGate({ removeRoleIds: [X, Y] });
    held.add(Y);
    onChange = (method, id) => (method === "DELETE" && id === X ? error(500) : undefined);
    expect(text(await pass())).toContain(`Not removed yet: <@&${X}>, <@&${Y}>`);
    onChange = () => undefined;
    clear();
    await start();
    expect(changes()).toEqual(["-X", "-Y"]);
    expect(await last()).toMatchObject({ grant_status: "granted" });
  });

  it("does not give back a role that was taken away, and keeps the old role", async () => {
    failB();
    await pass();
    held.delete(A);
    onChange = () => undefined;
    clear();
    const result = text(await start());
    expect(changes()).toEqual(["+B"]);
    expect(result).toContain("can't be used again");
    expect(held.has(A)).toBe(false);
    expect(held.has(X)).toBe(true);
    expect(await last()).toMatchObject({ grant_status: "granted" });
    expect(text(await start())).toContain("Question 1 / 2");
  });

  it("records a role as received once it was seen, even without a successful grant", async () => {
    failB();
    await pass();
    held.add(B);
    await h.click(`quiz:review:${(await last()).id}:0`, who());
    held.delete(B);
    onChange = () => undefined;
    clear();
    await start();
    expect(changes()).toEqual([]);
    expect(held.has(X)).toBe(true);
  });

  it("does not remove anything when the new roles cannot be confirmed", async () => {
    let broken = true;
    const respond = h.state.respond;
    h.state.respond = (url, method) => (broken && url.endsWith(`/members/${USER}`) ? error(500) : respond(url, method));
    expect(text(await pass())).toContain("no role was removed");
    expect(changes()).toEqual(["+A", "+B"]);
    // Discord がまだ反映していないように見えるときも、外さずに待つ
    broken = false;
    held.delete(B);
    await h.d1.prepare("UPDATE quiz_sessions SET role_progress_json = ?").bind(JSON.stringify({ [A]: "granted" })).run();
    onChange = (method) => (method === "PUT" ? new Response(null, { status: 204 }) : undefined);
    expect(text(await start())).toContain("could not be confirmed yet");
    expect(held.has(X)).toBe(true);
    expect(await last()).toMatchObject({ grant_status: "pending" });
  });

  it("confirms a removal whose outcome was unknown", async () => {
    onChange = (method, id) => {
      if (method !== "DELETE") return undefined;
      held.delete(id);
      return error(503);
    };
    expect(text(await pass())).toContain("Removed");
    expect(await last()).toMatchObject({ grant_status: "granted" });
  });

  it("stops within the time limit and continues later", async () => {
    const all = ["31", "32", "33", "34", "35"].map((n) => `3000000000000000${n}`);
    for (const id of all) guild.set(id, role(id));
    await setGate({ roleId: all[0], extraRoleIds: all.slice(1) });
    const began = { at: 0 };
    onChange = () => {
      began.at ||= h.state.now.getTime();
      h.advance(5);
      return undefined;
    };
    expect(text(await pass())).toContain("ran out of time");
    expect(h.state.now.getTime() - began.at).toBeLessThanOrEqual(20_000);
    const first = changes().length;
    expect(first).toBeLessThan(5);
    expect(held.has(X)).toBe(true);
    await start();
    expect(h.grants()).toHaveLength(5);
    expect(await last()).toMatchObject({ grant_status: "granted" });
    expect(held.has(X)).toBe(false);
  });

  it("stops trying the other roles when Discord is busy", async () => {
    onChange = () => error(429);
    expect(text(await pass())).toContain("Discord is busy");
    expect(changes()).toEqual(["+A", "+A", "+A"]);
  });

  it("runs once for repeated clicks and recovers from a run that was cut off", async () => {
    failB();
    await pass();
    onChange = () => undefined;
    clear();
    await Promise.all([start(), start(), retry()]);
    expect(changes()).toEqual(["+B", "-X"]);

    await h.d1.prepare("DELETE FROM quiz_sessions").run();
    held = new Set([X]);
    failB();
    await pass();
    await h.d1.prepare("UPDATE quiz_sessions SET grant_claimed_at = ?").bind(h.state.now.getTime()).run();
    onChange = () => undefined;
    clear();
    expect(text(await start())).toContain("already updating your roles");
    expect(changes()).toEqual([]);
    h.advance(60);
    await start();
    expect(changes()).toEqual(["+B", "-X"]);
  });

  it("belongs to the member and server that passed", async () => {
    failB();
    await pass();
    onChange = () => undefined;
    clear();
    const id = `quiz:grant:${(await last()).id}`;
    expect(text(await h.click(id, { user: "200000000000000002" }))).toContain("attempt has ended");
    expect(text(await h.click(id, { guild: "100000000000000002" }))).toContain("attempt has ended");
    expect(changes()).toEqual([]);
  });
});

describe("changes to the gate after a pass", () => {
  it("ends old passes when either set changes, even if it is changed back", async () => {
    for (const values of [{ extraRoleIds: [B, C] }, { extraRoleIds: [] }, { removeRoleIds: [Y] }, { removeRoleIds: [] }] as GateChanges[]) {
      await h.d1.prepare("DELETE FROM quiz_sessions").run();
      await setGate(TARGETS);
      held = new Set([X, Y]);
      onChange = (_, id) => (id === B ? error(403, 50013) : undefined);
      await pass();
      onChange = () => undefined;
      clear();
      await setGate(values);
      const changed = text(await retry());
      expect(changed).toContain("can't be used to get a role");
      expect(changed).toContain(`Before the change, you were given <@&${A}>`);
      await setGate(TARGETS);
      expect(text(await retry())).toContain("can't be used to get a role");
      expect(text(await start())).toContain("Question 1 / 2");
      expect(changes()).toEqual([]);
    }
  });

  it("keeps passes usable when other settings or the same roles are saved", async () => {
    onChange = () => error(403, 50013);
    await pass();
    const before = (await gateRow())!.roles_revision;
    await setGate({ ...TARGETS, title: "Renamed" });
    expect((await gateRow())!.roles_revision).toBe(before);
    onChange = () => undefined;
    expect(text(await retry())).toContain("You have been given");
  });

  it("stops in the middle when the roles change or the gate is deleted", async () => {
    onChange = async (_, id) => {
      if (id === A) await setGate({ removeRoleIds: [Y] });
      return undefined;
    };
    expect(text(await pass())).toContain("can't be used to get a role");
    expect(changes()).toEqual(["+A"]);
    expect(await progress()).toEqual({ [A]: "granted" });

    held = new Set([X, Y]);
    clear();
    onChange = async (_, id) => {
      if (id === B) await h.d1.prepare("DELETE FROM gates").run();
      return undefined;
    };
    expect(text(await pass())).toContain("attempt has ended");
    expect(changes()).toEqual(["+A", "+B"]);
    expect(held.has(Y)).toBe(true);
  });
});

describe("safety checks on every role", () => {
  it("never changes dangerous, managed or deleted roles, but handles the others", async () => {
    guild.set(B, role(B, { permissions: "8" }));
    expect(text(await pass())).toContain("the bot can't give it out");
    expect(changes()).toEqual(["+A"]);
    guild.set(B, role(B, { managed: true }));
    clear();
    expect(text(await retry())).toContain("managed by an integration");
    guild.delete(B);
    expect(text(await retry())).toContain("no longer exists");
    expect(changes()).toEqual([]);
    guild.set(B, role(B));
    guild.set(X, role(X, { permissions: "8" }));
    expect(text(await retry())).toContain("the bot can't remove it");
    expect(changes()).toEqual(["+B"]);
    expect(held.has(X)).toBe(true);
  });

  it("changes nothing when the roles cannot be read", async () => {
    const respond = h.state.respond;
    h.state.respond = (url, method) => (url.endsWith("/roles") ? error(500) : respond(url, method));
    expect(text(await pass())).toContain("Discord returned an error");
    expect(changes()).toEqual([]);
  });

  it("reports problems with every role before posting and in the diagnosis", async () => {
    const strong = "268435456";
    const setup = (roles: any[]) => ({ guildId: GUILD, roles: [...roles, role(BOT_ROLE, { position: 5, permissions: strong })], botRoleIds: [BOT_ROLE] });
    const codes = (...roles: any[]) => diagnoseRoles(setup(roles), { grant: [A, B], remove: [X] }).map((i) => i.code);
    expect(codes(role(A), role(B), role(X))).toEqual([]);
    expect(codes(role(A), role(X, { permissions: "8" }))).toEqual(["role_missing", "remove_role_dangerous"]);
    expect(codes(role(A, { managed: true }), role(B, { position: 6 }), role(X, { position: 6 }))).toEqual(["role_not_assignable", "bot_role_too_low"]);
    expect(codes(role(A), role(B))).toEqual(["remove_role_missing"]);
    expect(codes(role(A), role(B), role(X, { managed: true }))).toEqual(["remove_role_not_removable"]);

    guild.set(X, role(X, { position: 10 }));
    const id = await h.gateId();
    const diagnosis = text(await h.admin(`admin:diagnose:${id}:0`));
    expect(diagnosis).toContain(`highest role is not above <@&${X}>`);
    expect(diagnosis).toContain(`Roles to remove after passing: <@&${X}>`);
    const channel = { values: [LOG], data: { component_type: 8, resolved: { channels: { [LOG]: { id: LOG, permissions: "3072" } } } } };
    expect(text(await h.admin(`admin:channel:${id}`, channel))).toContain("was not posted");
    guild.set(X, role(X));
    expect(text(await h.admin(`admin:channel:${id}`, channel))).toContain("Posted");
    const panel = posts(LOG)[0].embeds[0].description;
    expect(panel).toContain(`**Roles you get:** <@&${A}>, <@&${B}>`);
    expect(panel).toContain(`**Removed when you pass:** <@&${X}>`);
    // 変更は投稿済みのパネルにも反映される
    clear();
    await submit([A], [X], ADMIN);
    const edited = h.state.requests.find((r) => r.method === "PATCH" && r.url.includes("/channels/"))!;
    expect(JSON.parse(edited.init!.body as string).embeds[0].description).toContain(`**Role you get:** <@&${A}>\n`);
  });
});

async function submit(grant: string[], remove: string[] | undefined, by: object = {}, target?: string) {
  const roles = Object.fromEntries([...grant, ...(remove ?? [])].map((id) => [id, guild.get(id) ?? role(id)]));
  return h.submit(
    target ?? `admin:edit:${await h.gateId()}`,
    { title: "Gate", description: "", role: grant, ...(remove && { remove }) },
    { roles },
    by,
  );
}

describe("choosing the roles", () => {
  const saved = async () => {
    const row = (await gateRow())!;
    return { grant: [row.role_id, ...JSON.parse(row.extra_role_ids_json)], remove: JSON.parse(row.remove_role_ids_json) };
  };

  it("saves and shows both sets, and can clear the removals", async () => {
    await h.d1.prepare("DELETE FROM gates").run();
    expect(text(await submit([C, A, B], [Y, X], ADMIN, "admin:new"))).toContain(`Roles to grant: <@&${A}>, <@&${B}>, <@&${C}>`);
    expect(await saved()).toEqual({ grant: [A, B, C], remove: [X, Y] });
    const modal = await h.admin(`admin:edit:${await h.gateId()}`);
    const [grantSelect, removeSelect] = modal.data.components.slice(-2).map((c: any) => c.component);
    expect(grantSelect).toMatchObject({ min_values: 1, max_values: 5, default_values: [A, B, C].map((id) => ({ id })) });
    expect(removeSelect).toMatchObject({ min_values: 0, required: false, default_values: [{ id: X }, { id: Y }] });
    expect(text(await submit([A], [], ADMIN))).toContain("Saved");
    expect(await saved()).toEqual({ grant: [A], remove: [] });
  });

  it("rejects duplicates, overlaps, the required role as a reward and too many roles", async () => {
    const before = await saved();
    await setGate({ requiredRoleId: Y });
    expect(text(await submit([A, A], [], ADMIN))).toContain("different roles");
    expect(text(await submit([A, B], [B], ADMIN))).toContain("both granted and removed");
    expect(text(await submit([A, Y], [X], ADMIN))).toContain("must be different");
    expect(text(await submit([], [X], ADMIN))).toContain("Select a role");
    expect(text(await submit([A, B, C, X, Y, OTHER], [], ADMIN))).toContain("up to 5");
    const require = (id: string) =>
      h.gateId().then((gate) => h.admin(`admin:required:${gate}`, { values: [id], who: ADMIN, data: { component_type: 6, resolved: { roles: { [id]: { id } } } } }));
    expect(text(await require(B))).toContain("must be different");
    expect(await saved()).toEqual(before);
    // 必要なロールを合格後に外すのはよい
    expect(text(await require(X))).not.toContain("❌");
  });

  it("rejects dangerous, managed, @everyone and deleted roles in both sets", async () => {
    const before = await saved();
    for (const [bad, message] of [
      [role(Y, { permissions: "8" }), "admin or moderation permissions"],
      [role(Y, { managed: true }), "managed by an integration"],
    ] as const) {
      guild.set(Y, bad);
      expect(text(await submit([A, Y], [X], ADMIN))).toContain(message);
      expect(text(await submit([A, B], [Y], ADMIN))).toContain(message);
    }
    expect(text(await submit([A, GUILD], [X], ADMIN))).toContain("@everyone");
    expect(text(await submit([A, B], [GUILD], ADMIN))).toContain("@everyone");
    guild.delete(Y);
    expect(text(await submit([A, B, Y], [X], ADMIN))).toContain("no longer exists");
    expect(await saved()).toEqual(before);
  });

  it("lets only administrators change the removals, including clearing them", async () => {
    for (const remove of [[], [Y], [X, Y]]) expect(text(await submit([A, B], remove))).toContain("Administrator permission");
    expect(text(await submit([A], [X], {}, "admin:new"))).toContain("Administrator permission");
    // 解除の指定を変えなければ、サーバー管理だけで変更できる。旧バージョンのフォームは、解除の指定を含まない
    expect(text(await submit([A, C], [X]))).toContain("Saved");
    expect(text(await submit([A, B], undefined))).toContain("Saved");
    expect(await saved()).toEqual({ grant: [A, B], remove: [X] });
  });

  it("requires authority over every role, old and new", async () => {
    const mention = "131072";
    for (const strong of [A, B, X]) {
      guild.set(strong, role(strong, { permissions: mention }));
      const id = await h.gateId();
      const denied = "permissions that you do not have";
      for (const action of ["pause", "delete", "attempts", "preview"]) expect(text(await h.admin(`admin:${action}:${id}`)), action).toContain(denied);
      expect(text(await h.admin(`admin:cooldown:${id}`, { values: ["0"] }))).toContain(denied);
      expect(text(await submit([C], [X]))).toContain(denied);
      expect(text(await h.admin(`admin:pause:${id}`, { who: { permissions: String(32 + 131072) } }))).toContain("Paused");
      await h.admin(`admin:resume:${id}`, { who: ADMIN });
      guild.set(strong, role(strong));
    }
    guild.set(C, role(C, { permissions: mention }));
    expect(text(await submit([A, C], [X]))).toContain("permissions that you do not have");
  });

  it("protects the questions of a gate that removes a strong role", async () => {
    await h.seed([question("own")], { slug: "own", guildId: GUILD });
    await setGate({ rules: rules("guild:math=1") });
    guild.set(X, role(X, { permissions: "131072" }));
    const id = await h.d1.prepare("SELECT id FROM quiz_packs WHERE guild_id = ?").bind(GUILD).first("id");
    expect(text(await h.admin(`admin:delete-pack:${id}`))).toContain("permissions that you do not have");
  });

  it("does not save a form that was opened before another change", async () => {
    const modal = await h.admin(`admin:edit:${await h.gateId()}`);
    await setGate({ extraRoleIds: [C] });
    expect(text(await submit([A, B], [X], ADMIN, modal.data.custom_id))).toContain("changed by someone else");
    expect((await saved()).grant).toEqual([A, C]);
  });

  it("does not overwrite a newer change to the roles", async () => {
    const db = h.db;
    const stale = await createGate(db, GUILD, { title: "Other", description: null, roleId: A }, h.state.now);
    expect(stale).toMatchObject({ extraRoleIds: [], removeRoleIds: [], rolesRevision: 1 });
    expect(await updateGate(db, stale, { extraRoleIds: [B] }, h.state.now)).toMatchObject({ rolesRevision: 2 });
    expect(await updateGate(db, stale, { extraRoleIds: [C] }, h.state.now)).toBeUndefined();
  });
});

describe("logs and history", () => {
  beforeEach(() =>
    h.d1
      .prepare("INSERT INTO guild_settings (guild_id, log_channel_id, attempt_log_channel_id, admin_log_channel_id, updated_at) VALUES (?, ?, ?, ?, 0)")
      .bind(GUILD, ERRORS, LOG, LOG)
      .run(),
  );

  it("shows partial results and the final result", async () => {
    onChange = (_, id) => (id === B ? error(403, 50013) : undefined);
    await pass();
    const [passed] = posts(LOG);
    expect(passed.embeds[0].title).toBe("✅ Passed");
    for (const part of [`Given: <@&${A}>`, `Not given yet: <@&${B}>`, `Not removed yet: <@&${X}>`, "Not finished"]) {
      expect(passed.embeds[0].description).toContain(part);
    }
    expect(posts(ERRORS)[0].embeds[0].description).toContain(`cannot receive <@&${B}>`);
    const history = async () => text(await h.admin(`admin:member:${await h.gateId()}:${USER}:0`));
    expect(await history()).toContain(`<@&${A}> given, ⚠️ <@&${B}> not given yet, ⚠️ <@&${X}> not removed yet`);

    await retry();
    expect(posts(LOG)).toHaveLength(1);
    onChange = (method) => (method === "DELETE" ? error(403, 50013) : undefined);
    await retry();
    expect(posts(ERRORS).at(-1).embeds[0].description).toContain(`keep <@&${X}>`);
    onChange = () => undefined;
    await retry();
    const final = posts(LOG).at(-1).embeds[0];
    expect(final.title).toBe("✅ Role update finished after a retry");
    expect(final.description).toContain(`Removed: <@&${X}>`);
    expect(await history()).toContain(`<@&${A}>, <@&${B}> given, <@&${X}> removed`);
  });

  it("records changes to both sets in the admin log", async () => {
    await submit([A, C], [Y], ADMIN);
    const { description } = posts(LOG)[0].embeds[0];
    expect(description).toContain(`Roles to grant: <@&${A}>, <@&${B}> → <@&${A}>, <@&${C}>`);
    expect(description).toContain(`Roles to remove after passing: <@&${X}> → <@&${Y}>`);
  });
});
