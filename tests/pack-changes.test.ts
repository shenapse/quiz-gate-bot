import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/client";
import { createGate, updateGate } from "../src/services/gates";
import { applyPackChange, buildPackDelete } from "../src/services/pack-changes";
import { readQuizState } from "../src/services/packs";
import { createHarness, defaultRespond, GUILD, MANAGE_GUILD, OTHER_GUILD, question, ROLE, rules, type Harness } from "./helpers";

let h: Harness;
beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h = await createHarness();
});
afterAll(() => h.dispose());

const STRONG = "300000000000000007";
const SAFE = "300000000000000002";
const CHANNEL = "400000000000000001";
const ADMIN = { permissions: "8" };
const DENIED = "permissions that you do not have";
const text = (message: any): string => JSON.stringify(message.data);
const components = (message: any): any[] => (message.data.components ?? []).flatMap((r: any) => r.components);
const press = (message: any, label: string, who = {}) =>
  h.admin(components(message).find((c) => c.label === label).custom_id, { who });

/** ロールごとの権限を返すサーバーにし、アップロードされるファイルの内容を `file` にする */
let file: object;
let permissions: Record<string, string>;
let onRequest: (url: string) => Promise<void> | void;
const pack = (questions: object[], extra: object = {}) => ({ slug: "mine", name: "Mine", questions, ...extra });
const upload = async (who = {}) => {
  await h.submit(
    "admin:import",
    { file: ["1"] },
    { attachments: { 1: { id: "1", filename: "e.json", url: "https://cdn.discordapp.com/e.json" } } },
    who,
  );
  return { data: JSON.parse(h.state.requests.at(-1)!.init!.body as string) };
};
const addGate = async (title: string, rule: string, roleId = ROLE) => {
  const db = createDb(h.d1);
  const gate = await createGate(db, GUILD, { title, description: null, roleId }, h.state.now);
  return (await updateGate(db, gate, { rules: rules(rule) }, h.state.now))!;
};
const packId = async () => (await h.d1.prepare("SELECT id FROM quiz_packs WHERE guild_id = ?").bind(GUILD).first<string>("id"))!;
const keys = async () =>
  (await h.d1.prepare("SELECT question_key AS k FROM questions JOIN quiz_packs p ON p.id = pack_id WHERE p.guild_id = ? ORDER BY 1").bind(GUILD).all()).results.map((r) => r.k);
const pending = () => h.d1.prepare("SELECT count(*) AS n FROM pack_confirmations").first<number>("n");

beforeEach(async () => {
  await h.reset();
  permissions = { [ROLE]: "0", [SAFE]: "0", [STRONG]: "8" };
  onRequest = () => {};
  h.state.respond = async (url) => {
    await onRequest(url);
    if (url.startsWith("https://cdn")) return Response.json(file);
    const one = /\/guilds\/\d+\/roles\/(\d+)$/.exec(url)?.[1];
    if (one) return permissions[one] ? Response.json({ id: one, permissions: permissions[one] }) : new Response("{}", { status: 404 });
    if (/\/guilds\/\d+\/roles$/.test(url)) {
      const own = Object.entries(permissions).map(([id, p]) => ({ id, permissions: p, position: 1, managed: false }));
      const bot = await (defaultRespond(url).json() as Promise<any[]>);
      return Response.json([...own, ...bot.filter((r) => !(r.id in permissions))]);
    }
    return defaultRespond(url);
  };
  await h.seed([question("1"), question("2", "math/algebra")], { slug: "mine", guildId: GUILD });
});

describe("updating a quiz pack", () => {
  it("saves at once when every gate can still be started", async () => {
    await addGate("Uses it", "guild:math=2");
    file = pack([question("1"), question("3", "math/geometry")]);
    expect(text(await upload())).toContain("Saved quiz pack");
    expect(await keys()).toEqual(["1", "3"]);
    expect(await pending()).toBe(0);
  });

  it("asks first when a gate would become unusable, and changes nothing if canceled", async () => {
    await addGate("Breaks", "guild:math=2");
    await addGate("Fine", "guild:math=1");
    await addGate("Unrelated", "builtin:math=1");
    await addGate("Broken before", "guild:math=9");
    file = pack([question("1"), question("2", "math/algebra", { enabled: false })]);
    const confirm = await upload();
    expect(confirm.data.embeds[0].title).toContain("Update quiz pack");
    const { description } = confirm.data.embeds[0];
    expect(description).toContain("• Breaks — ⚠️ cannot be started after this");
    expect(description).toMatch(/• Fine(\n|$)/);
    expect(description).toContain("• Broken before — already cannot be started");
    expect(description).toContain("1 gate will not have");
    expect(description).not.toContain("Unrelated");
    expect(await keys()).toEqual(["1", "2"]);

    expect(text(await press(confirm, "Cancel"))).toContain("Nothing was changed");
    expect(text(await press(confirm, "Update anyway"))).toContain("already used");
    expect(text(await press(confirm, "Cancel"))).toContain("already used");
    expect(await h.d1.prepare("SELECT enabled FROM questions WHERE question_key = '2'").first("enabled")).toBe(1);
  });

  it("saves the uploaded file once it is confirmed, and only once", async () => {
    await addGate("Breaks", "guild:math=2");
    file = pack([question("9", "math", { prompt: "新しい \"問題\"" })]);
    const confirm = await upload();
    file = pack([question("other")]);
    const replies = (await Promise.all([press(confirm, "Update anyway"), press(confirm, "Update anyway")])).map(text);
    expect(replies.filter((reply) => reply.includes("Saved quiz pack"))).toHaveLength(1);
    expect(replies.filter((reply) => reply.includes("already used"))).toHaveLength(1);
    expect(await keys()).toEqual(["9"]);
    expect(await h.d1.prepare("SELECT revision FROM quiz_packs").first("revision")).toBe(2);
    expect(await pending()).toBe(0);
  });

  it("judges with the real drawing rules: overlapping categories and other packs", async () => {
    await addGate("Overlap", "guild:math=1, guild:math/algebra=1");
    // 2問とも algebra なら足りるが、algebra が0問では足りない
    file = pack([question("1", "math/algebra"), question("2", "math/algebra/linear")]);
    expect(text(await upload())).toContain("Saved");
    file = pack([question("1"), question("2")]);
    expect(text(await upload())).toContain("cannot be started after this");
    // 1問が両方の条件に合っても、重複しては出題できない
    file = pack([question("1", "math/algebra")]);
    expect(text(await upload())).toContain("cannot be started after this");
    await h.seed([question("x")], { slug: "extra", guildId: GUILD });
    expect(text(await upload())).toContain("Saved");
    // 組み込みとほかのサーバーの問題は代わりにならない
    await h.seed([question("b", "math/algebra")]);
    await h.seed([question("o", "math/algebra")], { slug: "mine", guildId: OTHER_GUILD });
    file = pack([question("1")]);
    expect(text(await upload())).toContain("cannot be started after this");
  });

  it("accepts a confirmation only from the same person and server, within 15 minutes", async () => {
    await addGate("Breaks", "guild:math=2");
    file = pack([question("1")]);
    const confirm = await upload();
    for (const who of [{ user: "200000000000000002" }, { guild: OTHER_GUILD }]) {
      expect(text(await press(confirm, "Update anyway", who))).toContain("expired");
      expect(text(await press(confirm, "Cancel", who))).toContain("expired");
    }
    expect(text(await press(confirm, "Update anyway", { permissions: "0" }))).toContain("Manage Server");
    h.advance(15 * 60);
    expect(text(await press(confirm, "Update anyway"))).toContain("expired");
    expect(await keys()).toEqual(["1", "2"]);

    // 期限の切れた確認は、次の確認を出すときに片付ける
    const old = await upload({ user: "200000000000000002" });
    expect(await pending()).toBe(1);
    const latest = await upload({ user: "200000000000000002" });
    expect(await pending()).toBe(1);
    const who = { user: "200000000000000002" };
    expect(text(await press(old, "Update anyway", who))).toContain("already used");
    expect(text(await press(latest, "Update anyway", who))).toContain("Saved");
  });

  it("does not overwrite someone else's update with an old confirmation", async () => {
    await addGate("Breaks", "guild:math=2");
    file = pack([question("1")]);
    const update = await upload();
    const remove = await h.admin(`admin:delete-pack:${await packId()}`, { who: { user: "200000000000000002" } });
    await h.seed([question("new1"), question("new2")], { slug: "mine", guildId: GUILD });
    expect(text(await press(update, "Update anyway"))).toContain("Someone else changed");
    expect(text(await press(remove, "Delete", { user: "200000000000000002" }))).toContain("Someone else changed");
    expect(await keys()).toEqual(["new1", "new2"]);

    // 削除して同じ slug で作り直されたパックも、別のパックとして扱う
    const again = await upload();
    await h.d1.prepare("DELETE FROM quiz_packs").run();
    await h.seed([question("fresh")], { slug: "mine", guildId: GUILD });
    await h.seed([question("fresh")], { slug: "mine", guildId: GUILD });
    expect(text(await press(again, "Update anyway"))).toContain("Someone else changed");
    expect(await keys()).toEqual(["fresh"]);
  });

  it("asks again when more gates would break than were shown", async () => {
    await addGate("First", "guild:math=2");
    file = pack([question("1")]);
    const first = await upload();
    await addGate("Second", "guild:math/algebra=1");
    const second = await press(first, "Update anyway");
    expect(text(second)).toContain("changed since the last screen");
    expect(text(second)).toContain("Second");
    expect(await keys()).toEqual(["1", "2"]);
    expect(text(await press(first, "Update anyway"))).toContain("already used");
    // 影響が減っただけなら、そのまま確定できる
    await h.d1.prepare("DELETE FROM gates WHERE title = 'First'").run();
    expect(text(await press(second, "Update anyway"))).toContain("Saved");
  });

  it("checks permissions again when confirming", async () => {
    const gate = await addGate("Breaks", "guild:math=2");
    file = pack([question("1")]);
    const confirm = await upload();
    permissions[ROLE] = "8";
    expect(text(await press(confirm, "Update anyway"))).toContain(DENIED);
    expect(await keys()).toEqual(["1", "2"]);
    permissions[ROLE] = "0";
    await updateGate(createDb(h.d1), gate, { roleId: STRONG }, h.state.now);
    expect(text(await press(confirm, "Update anyway"))).toContain(DENIED);
    expect(text(await press(confirm, "Update anyway", ADMIN))).toContain("Saved");
  });

  it("re-evaluates when a gate changes while the change is being saved", async () => {
    await addGate("Fine", "guild:math=1");
    file = pack([question("1")]);
    let once = true;
    onRequest = async (url) => {
      if (!url.endsWith("/roles") || !once) return;
      once = false;
      await addGate("Added meanwhile", "guild:math=2");
    };
    expect(text(await upload())).toContain("Added meanwhile — ⚠️ cannot be started after this");
    expect(await keys()).toEqual(["1", "2"]);

    // 対象のパック自体が更新されたときは、上書きしない
    await h.d1.prepare("DELETE FROM gates WHERE title = 'Added meanwhile'").run();
    once = true;
    onRequest = async (url) => {
      if (!url.endsWith("/roles") || !once) return;
      once = false;
      await h.seed([question("theirs")], { slug: "mine", guildId: GUILD });
    };
    expect(text(await upload())).toContain("Someone else changed");
    expect(await keys()).toEqual(["theirs"]);
  });

  it("writes nothing if anything relevant changed after it was read", async () => {
    const db = createDb(h.d1);
    const gate = await addGate("Gate", "guild:math=1");
    const remove = [buildPackDelete(GUILD, await packId())];
    for (const change of [
      () => updateGate(db, gate, { rules: rules("guild:math=2") }, h.state.now),
      () => addGate("New", "guild:math=1"),
      () => h.seed([question("b")]),
      () => h.seed([question("1")], { slug: "other", guildId: GUILD }),
      () => h.d1.prepare("DELETE FROM quiz_packs WHERE slug = 'other'").run(),
    ]) {
      const state = await readQuizState(db, GUILD);
      await change();
      expect(await applyPackChange(h.d1, state, remove, null)).toBe(false);
      expect(await keys()).toEqual(expect.arrayContaining(["1", "2"]));
    }
    // ほかのサーバーの変更は関係しない
    const state = await readQuizState(db, GUILD);
    await h.seed([question("o")], { slug: "o", guildId: OTHER_GUILD });
    expect(await applyPackChange(h.d1, state, remove, "missing")).toBe(false);
    expect(await applyPackChange(h.d1, state, remove, null)).toBe(true);
    expect(await keys()).toEqual([]);
  });
});

describe("deleting a quiz pack", () => {
  it("shows the same impact, and returns to the pack when canceled", async () => {
    await addGate("Breaks", "guild:math=1, guild:math/algebra=1");
    const confirm = await h.admin(`admin:delete-pack:${await packId()}`);
    expect(text(confirm)).toContain("Breaks — ⚠️ cannot be started after this");
    expect(text(await press(confirm, "Cancel"))).toContain("Download");
    expect(text(await press(await h.admin(`admin:delete-pack:${await packId()}`), "Delete"))).toContain("Deleted quiz pack");
    expect(await keys()).toEqual([]);
  });
});

describe("permissions for gates with a strong role", () => {
  const gateRow = () => h.d1.prepare("SELECT * FROM gates WHERE title = 'Strong'").first<Record<string, any>>();
  const submitRole = (id: string, roleId: string, who = {}) =>
    h.submit(
      `admin:edit:${id}`,
      { title: "Strong", description: "", role: [roleId] },
      { roles: { [roleId]: { id: roleId, managed: false, permissions: permissions[roleId] } } },
      who,
    );
  const channel = { values: [CHANNEL], data: { component_type: 8, resolved: { channels: { [CHANNEL]: { id: CHANNEL, permissions: "3072" } } } } };

  it("refuses every operation, including through buttons that are already on screen", async () => {
    const { id } = await addGate("Strong", "guild:math=1", STRONG);
    const before = await gateRow();
    for (const [action, options] of [
      ["pass", { values: ["50"] }],
      ["cooldown", { values: ["0"] }],
      ["flags", { values: [] }],
      ["pause", {}],
      ["resume", {}],
      ["channel", channel],
      ["preview", {}],
      ["delete", {}],
      ["confirm-delete", {}],
    ] as const) {
      expect(text(await h.admin(`admin:${action}:${id}`, options as object)), action).toContain(DENIED);
    }
    expect(text(await submitRole(id, SAFE))).toContain(DENIED);
    expect(text(await h.admin(`admin:download:${await packId()}`))).toContain(DENIED);
    expect(text(await h.admin(`admin:delete-pack:${await packId()}`))).toContain(DENIED);
    expect(await gateRow()).toEqual(before);
    expect(h.state.requests.some((r) => r.url.includes("/channels/"))).toBe(false);
    expect(await h.d1.prepare("SELECT count(*) AS n FROM quiz_sessions").first("n")).toBe(0);
  });

  it("refuses everything when the role's permissions cannot be checked", async () => {
    const { id } = await addGate("Strong", "guild:math=1", STRONG);
    const respond = h.state.respond;
    h.state.respond = (url, method) => (url.includes("/roles") ? new Response("", { status: 500 }) : respond(url, method));
    for (const action of ["pause", "preview", "confirm-delete"]) {
      expect(text(await h.admin(`admin:${action}:${id}`)), action).toContain("nothing was done");
    }
    expect(text(await h.admin(`admin:download:${await packId()}`))).toContain("nothing was done");
    expect(await gateRow()).toMatchObject({ paused_at: null });
  });

  it("lets administrators pause, preview, repair and delete it, but never give the role out", async () => {
    const { id } = await addGate("Strong", "guild:math=1", STRONG);
    const act = async (action: string, options = {}) => text(await h.admin(`admin:${action}:${id}`, { who: ADMIN, ...options }));
    expect(await act("pause")).toContain("Paused");
    expect(await act("resume")).toContain("cannot give out a role");
    expect(await act("pass", { values: ["50"] })).toContain("cannot give out a role");
    expect(await act("channel", channel)).toContain("won't give it out");
    expect(await act("preview")).toContain("Question 1 / 1");
    expect(text(await submitRole(id, SAFE, ADMIN))).toContain("Saved");
    expect(await act("resume")).toContain("Resumed");
    expect(await act("confirm-delete")).toContain("Deleted");
  });

  it("checks both the old and the new role when the role is changed", async () => {
    // 「全員にメンション」は危険なロールではないが、持っていない人は扱えない
    permissions[STRONG] = "131072";
    const who = { permissions: String(32 + 131072) };
    const { id } = await addGate("Strong", "guild:math=1", STRONG);
    expect(text(await submitRole(id, SAFE))).toContain(DENIED);
    expect(text(await submitRole(id, SAFE, who))).toContain("Saved");
    expect(text(await submitRole(id, STRONG))).toContain(DENIED);
    expect(await gateRow()).toMatchObject({ role_id: SAFE });
    expect(text(await submitRole(id, STRONG, who))).toContain("Saved");
  });

  it("does not reveal its answers through other gates, categories or explanations", async () => {
    await h.seed([question("b", "maths")]);
    await addGate("Strong", "guild:math/algebra=1", STRONG);
    const { id: weak } = await addGate("Weak", "guild:math=2");
    const { id: other } = await addGate("Other", "builtin:maths=1");
    const tryFirst = async (name: string) => {
      const screen = components(await h.admin("admin:rules:practice:0"))[0];
      const key = screen.options.find((o: any) => o.label === name).value;
      return text(await h.admin(`admin:count:practice:${key}`, { values: ["1"] }));
    };
    expect(await tryFirst("Math")).toContain(DENIED);
    expect(await tryFirst("Math › Algebra")).toContain(DENIED);
    expect(await tryFirst("Maths")).toContain("Question 1 / 1");
    expect(text(await h.admin(`admin:preview:${weak}`))).toContain(DENIED);
    expect(text(await h.admin(`admin:preview:${other}`))).toContain("Question 1 / 1");
    expect(text(await h.admin(`admin:flags:${weak}`, { values: ["showExplanations"] }))).toContain(DENIED);
    expect(text(await h.admin(`admin:flags:${weak}`, { values: [] }))).not.toContain(DENIED);
    expect(text(await h.admin(`admin:flags:${other}`, { values: ["showExplanations"] }))).not.toContain(DENIED);
  });

  it("stops showing answers of a preview that was started before losing permission", async () => {
    const who = { permissions: MANAGE_GUILD };
    const { id } = await addGate("Gate", "guild:math=1");
    const preview = await h.admin(`admin:preview:${id}`);
    expect(text(await h.answer(preview, true))).toContain("Manage Server");
    expect(text(await h.finish(preview, true, who))).toContain("Answers and explanations");
    permissions[ROLE] = "8";
    const session = await h.d1.prepare("SELECT id FROM quiz_sessions").first<string>("id");
    expect(text(await h.click(`quiz:review:${session}:0`, who))).toContain(DENIED);
    expect(text(await h.click(`quiz:review:${session}:0`))).toContain("Manage Server");
    permissions[ROLE] = "0";
    expect(text(await h.click(`quiz:review:${session}:0`, who))).toContain("Answers and explanations");
  });

  describe("while a preview is in progress", () => {
    const who = { permissions: MANAGE_GUILD };
    const stored = () => h.d1.prepare("SELECT * FROM quiz_sessions").first<Record<string, any>>();
    const startCategory = async () => {
      const key = components(await h.admin("admin:rules:practice:0"))[0].options.find((o: any) => o.label === "Math").value;
      return h.admin(`admin:count:practice:${key}`, { values: ["2"] });
    };

    /** 続き・正解・結果を返さず、進捗も変えないことを、回答と再表示の両方で確かめる */
    const expectRefused = async (shown: any, clicker: object, reason: string) => {
      const before = (await stored())!;
      for (const act of [
        () => h.answer(shown, true, clicker),
        () => h.answer(shown, false, clicker),
        () => h.click(`quiz:review:${before.id}:0`, clicker),
      ]) {
        const from = h.state.requests.length;
        const response = text(await act());
        const sent = response + JSON.stringify(h.state.requests.slice(from).map((r) => r.init?.body));
        expect(response).toContain(reason);
        expect(sent).not.toMatch(/prompt \d|because \d|Score|Question \d/);
        expect(await stored()).toEqual(before);
      }
    };

    it("refuses answers to a gate preview once its role gets permissions the admin lacks", async () => {
      const { id } = await addGate("Gate", "guild:math=2");
      const first = await h.admin(`admin:preview:${id}`);
      permissions[ROLE] = "8";
      await expectRefused(first, who, DENIED);

      permissions[ROLE] = "0";
      const last = await h.answer(first, true, who);
      expect(text(last)).toContain("Question 2 / 2");
      permissions[ROLE] = "8";
      await expectRefused(last, who, DENIED);
      expect(text(await h.finish(last, true, ADMIN))).toContain("Answers and explanations");
    });

    it("refuses answers once the admin loses a permission of the role but keeps Manage Server", async () => {
      permissions[STRONG] = "131072";
      const { id } = await addGate("Strong", "guild:math=2", STRONG);
      const both = { permissions: String(32 + 131072) };
      const first = await h.admin(`admin:preview:${id}`, { who: both });
      await expectRefused(first, who, DENIED);
      await expectRefused(first, {}, "Manage Server");
      expect(text(await h.answer(first, true, both))).toContain("Question 2 / 2");
    });

    it("refuses answers when another gate with a strong role uses the same questions", async () => {
      const { id } = await addGate("Gate", "guild:math=2");
      const first = await h.admin(`admin:preview:${id}`);
      await addGate("Strong", "guild:math/algebra=1", STRONG);
      await expectRefused(first, who, DENIED);
    });

    it("refuses answers to a category preview once a gate with a strong role uses its questions", async () => {
      const first = await startCategory();
      expect(text(first)).toContain("Question 1 / 2");
      await addGate("Strong", "guild:math=1", STRONG);
      await expectRefused(first, who, DENIED);
      const last = await h.answer(first, true, ADMIN);
      await expectRefused(last, who, DENIED);
    });

    it("still checks the gate itself after its questions were moved to another category", async () => {
      const { id } = await addGate("Gate", "guild:math=2");
      const first = await h.admin(`admin:preview:${id}`);
      await h.seed([question("1", "history"), question("2", "history")], { slug: "mine", guildId: GUILD });
      permissions[ROLE] = "8";
      await expectRefused(first, who, DENIED);
    });

    it("refuses answers when the role's permissions cannot be checked", async () => {
      const { id } = await addGate("Gate", "guild:math=2");
      const first = await h.admin(`admin:preview:${id}`);
      const respond = h.state.respond;
      h.state.respond = (url, method) => (url.includes("/roles") ? new Response("", { status: 500 }) : respond(url, method));
      await expectRefused(first, who, "nothing was done");
    });

    it("responds before asking Discord, and records nothing until the check is done", async () => {
      const { id } = await addGate("Gate", "guild:math=2");
      const first = await h.admin(`admin:preview:${id}`);
      const before = await stored();
      const seen: unknown[] = [];
      onRequest = async (url) => {
        if (url.includes("/roles")) seen.push(await stored());
      };
      const response = await h.answer(first, true, who);
      expect(response.type).toBe(6);
      expect(text(response)).toContain("Question 2 / 2");
      expect(seen.length).toBeGreaterThan(0);
      for (const state of seen) expect(state).toEqual(before);
      expect(await stored()).toMatchObject({ current_index: 1 });
    });

    it("does not let someone else answer it", async () => {
      const { id } = await addGate("Gate", "guild:math=2");
      const first = await h.admin(`admin:preview:${id}`);
      await expectRefused(first, { ...ADMIN, user: "200000000000000002" }, "This attempt has ended");
    });

    it("does not affect real attempts or playing for fun", async () => {
      await addGate("Strong", "guild:math=2", STRONG);
      for (const roles of [[], [STRONG]]) {
        await h.d1.prepare("DELETE FROM quiz_sessions").run();
        h.state.requests = [];
        const next = await h.answer(await h.start({ roles }), false, { roles });
        expect(next.type).toBe(7);
        expect(text(next)).toContain("Question 2 / 2");
        expect(text(await h.finish(next, false, { roles }))).toContain("Not passed");
        expect(h.state.requests.some((r) => r.url.includes("/roles"))).toBe(false);
      }
    });
  });
});
