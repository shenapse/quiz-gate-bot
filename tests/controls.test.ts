import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/client";
import { diagnoseRoles } from "../src/discord/role-diagnosis";
import { MAX_PANELS_PER_SYNC } from "../src/handlers/panels";
import { deleteGate, pauseGate, updateGate } from "../src/services/gates";
import { startGateSession, startPractice } from "../src/services/sessions";
import { createHarness, defaultRespond, GUILD, guildRoles, MANAGE_GUILD, OTHER_GUILD, question, ROLE, rules, USER, type Harness } from "./helpers";

let h: Harness;
beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h = await createHarness();
});
afterAll(() => h.dispose());
beforeEach(async () => {
  await h.reset();
  await h.seed([question("1"), question("2")]);
  await h.createGate();
});

const REQUIRED = "300000000000000005";
const CHANNEL = "400000000000000001";
const CHANNEL_2 = "400000000000000002";
const text = (message: any): string => JSON.stringify(message.data);
const has = { roles: [REQUIRED] };
const sessions = async () => (await h.d1.prepare("SELECT * FROM quiz_sessions ORDER BY started_at, rowid").all<Record<string, any>>()).results;
const panels = async () => (await h.d1.prepare("SELECT * FROM panels ORDER BY message_id").all<Record<string, any>>()).results;
const act = async (action: string, options = {}) => h.admin(`admin:${action}:${await h.gateId()}`, options);
const isEdit = (url: string, method = "PATCH") => method === "PATCH" && /\/channels\/\d+\/messages\/\d+$/.test(url);
const edits = () =>
  h.state.requests
    .filter((r) => isEdit(r.url, r.method))
    .map((r) => ({ id: r.url.split("/").at(-1)!, body: JSON.parse(r.init!.body as string) }));
const onEdit = (respond: (url: string) => Response | Promise<Response>) => {
  h.state.respond = (url, method) => (isEdit(url, method) ? respond(url) : defaultRespond(url));
};
const post = async (channel = CHANNEL) => {
  const reply = await act("channel", {
    values: [channel],
    data: { component_type: 8, resolved: { channels: { [channel]: { id: channel, permissions: "3072" } } } },
  });
  h.advance(30);
  return reply;
};
const setRequired = (values: string[]) =>
  act("required", { values, data: { component_type: 6, resolved: { roles: Object.fromEntries(values.map((id) => [id, { id }])) } } });
const addPanels = (count: number, channel = (i: number) => String(500 + i)) =>
  h.gateId().then((id) =>
    h.d1.batch(
      Array.from({ length: count }, (_, i) =>
        h.d1.prepare("INSERT INTO panels (message_id, channel_id, guild_id, gate_id) VALUES (?, ?, ?, ?)").bind(String(9000 + i), channel(i), GUILD, id),
      ),
    ),
  );
/** 合格したがロールの付与に失敗した状態にする */
const passWithoutRole = async (who = {}) => {
  h.state.respond = (url) => (url.includes("/members/") ? Response.json({ code: 50013 }, { status: 403 }) : defaultRespond(url));
  const failed = await h.finish(await h.start(who), true, who);
  h.state.respond = defaultRespond;
  h.state.requests = [];
  return failed.data.components.at(-1).components[0].custom_id as string;
};

describe("posted start panels", () => {
  it("updates every posted panel, but only when what it shows changes", async () => {
    await post();
    await post();
    await post(CHANNEL_2);
    expect(await panels()).toHaveLength(3);
    expect(edits()).toHaveLength(0);

    expect(text(await act("cooldown", { values: ["60"] }))).toContain("Updated 3 start panels");
    expect(new Set(edits().map((e) => e.id)).size).toBe(3);
    for (const { body } of edits()) expect(body.embeds[0].description).toContain("1 minute");

    h.state.requests = [];
    await act("flags", { values: [] });
    expect(edits()).toHaveLength(0);
    expect(text(await h.submitGate(`admin:edit:${await h.gateId()}`, { title: "Renamed" }))).toContain("Updated 3");
    expect(edits()[0]!.body.embeds[0].title).toBe("Renamed");
    expect(text(await act("gate"))).toContain("Start panels: 3");
  });

  it("turns off the button when the gate is deleted and then forgets the panels", async () => {
    await post();
    await post(CHANNEL_2);
    expect(text(await act("delete"))).toContain("2 start panels");
    expect(text(await act("confirm-delete"))).toContain("Turned off the button on 2 start panels");
    for (const { body } of edits()) {
      expect(body.components[0].components[0].disabled).toBe(true);
      expect(body.embeds).toBeUndefined();
    }
    expect(await panels()).toHaveLength(0);
  });

  it("keeps panels of a deleted gate that could not be turned off, and offers to retry", async () => {
    await post();
    onEdit(() => Response.json({ code: 50001 }, { status: 403 }));
    const deleted = text(await act("confirm-delete"));
    expect(deleted).toContain(`Could not turn off 1 start panel in <#${CHANNEL}>`);
    expect(deleted).toContain("admin:close-old");
    expect(text(await h.admin("admin:gates:0", { who: { guild: OTHER_GUILD } }))).not.toContain("admin:close-old");
    h.state.respond = defaultRespond;
    const closed = text(await h.admin("admin:close-old"));
    expect(closed).toContain("Turned off the button on 1");
    expect(closed).not.toContain("admin:close-old");
    expect(await panels()).toHaveLength(0);
  });

  it("stops counting deleted messages and channels", async () => {
    await post();
    await post(CHANNEL_2);
    onEdit((url) => Response.json({ code: url.includes(CHANNEL_2) ? 10003 : 10008 }, { status: 404 }));
    const saved = text(await act("cooldown", { values: ["60"] }));
    expect(saved).not.toContain("Could not");
    expect(saved).toContain("Every recorded start panel of this gate was deleted");
    expect(text(await act("gate"))).toContain("Start panels: 0");
    // ゲートと一緒に、削除済みの投稿の記録も消える
    await act("confirm-delete");
    expect(await panels()).toHaveLength(0);
  });

  it("saves the change, reports failures once per channel and retries them on request", async () => {
    await post();
    await post();
    await post(CHANNEL_2);
    h.state.requests = [];
    onEdit((url) => (url.includes(CHANNEL_2) ? new Response(null, { status: 200 }) : Response.json({ code: 50001 }, { status: 403 })));
    const saved = text(await act("cooldown", { values: ["60"] }));
    expect(saved).toContain("Updated 1 start panel.");
    expect(saved).toContain(`Could not update 2 start panels in <#${CHANNEL}>`);
    expect(edits()).toHaveLength(2);
    expect(await h.d1.prepare("SELECT cooldown_seconds AS n FROM gates").first("n")).toBe(60);

    expect(text(await act("gate"))).toContain("2 may show old details");
    h.state.respond = defaultRespond;
    const retried = text(await act("sync"));
    expect(retried).toContain("Updated 2 start panels");
    expect(retried).not.toContain("admin:sync");
    expect(text(await act("sync"))).toContain("up to date");
  });

  it("handles many panels a limited number at a time", async () => {
    await addPanels(MAX_PANELS_PER_SYNC + 5);
    const first = text(await act("cooldown", { values: ["60"] }));
    expect(edits()).toHaveLength(MAX_PANELS_PER_SYNC);
    expect(first).toContain("5 start panels still to update");
    expect(text(await act("sync"))).toContain("Updated 5 start panels");
    expect(new Set(edits().map((e) => e.id)).size).toBe(MAX_PANELS_PER_SYNC + 5);
  });

  it("stops when it runs out of time, and continues later", async () => {
    await addPanels(10, () => "500");
    onEdit(() => {
      h.advance(3);
      return new Response(null, { status: 200 });
    });
    expect(text(await act("cooldown", { values: ["60"] }))).toContain("6 start panels still to update");
    expect(edits()).toHaveLength(4);
    expect(text(await act("sync"))).toContain("Updated 4 start panels");
  });

  it("ends with the latest settings when changes overlap", async () => {
    await post();
    let once = true;
    const shown: string[] = [];
    h.state.respond = async (url, method) => {
      if (!isEdit(url, method)) return defaultRespond(url);
      if (once) {
        once = false;
        // 更新中に別の管理者が変更する。処理中のパネルには触れず、先の更新に任せる
        expect(text(await h.admin(`admin:pause:${await h.gateId()}`))).toContain("still to update");
      }
      shown.push(edits().at(-1)!.body.embeds[0].description);
      return new Response(null, { status: 200 });
    };
    await act("cooldown", { values: ["60"] });
    expect(shown).toHaveLength(2);
    expect(shown[1]).toContain("paused");
    expect(shown[1]).toContain("1 minute");
    expect((await panels())[0]).toMatchObject({ claimed_at: null, attempted_at: null });
    expect(text(await act("sync"))).toContain("up to date");
  });

  it("recovers from an update that was cut off", async () => {
    await post();
    await h.d1.prepare("UPDATE panels SET claimed_at = ?, rendered_hash = NULL").bind(h.state.now.getTime()).run();
    expect(text(await act("sync"))).toContain("still to update");
    h.advance(60);
    expect(text(await act("sync"))).toContain("Updated 1 start panel");
  });

  it("closes a panel whose gate is deleted while it is being posted", async () => {
    h.state.respond = async (url) => {
      const db = createDb(h.d1);
      if (/\/messages$/.test(url)) await deleteGate(db, (await db.query.gates.findFirst())!);
      return defaultRespond(url);
    };
    await post();
    expect(edits()[0]!.body.components[0].components[0].disabled).toBe(true);
    expect(await panels()).toHaveLength(0);
  });

  it("does not report a posted panel as failed when it cannot be recorded", async () => {
    h.state.respond = (url) => (/\/messages$/.test(url) ? new Response("{}") : defaultRespond(url));
    const reply = text(await post());
    expect(reply).toContain("Posted the start panel");
    expect(reply).toContain("could not be recorded");
  });

  describe("posted before IDs were recorded", () => {
    const message = { id: "8001", channel_id: CHANNEL, flags: 0 };
    const press = async (id?: string, who = {}, extra = {}) =>
      h.click(`quiz:start:${id ?? (await h.gateId())}`, who, undefined, { ...message, ...extra });

    it("are recorded and refreshed once when someone presses them", async () => {
      expect(text(await press())).toContain("Question 1 / 2");
      await press();
      expect(edits()).toHaveLength(1);
      expect(await panels()).toMatchObject([{ message_id: "8001", channel_id: CHANNEL, guild_id: GUILD }]);
      expect(text(await act("cooldown", { values: ["60"] }))).toContain("Updated 1 start panel");
    });

    it("are turned off if their gate is gone", async () => {
      expect(text(await press("gone"))).toContain("no longer exists");
      expect(edits()[0]!.body.components[0].components[0].disabled).toBe(true);
      expect(await panels()).toHaveLength(0);
    });

    it("are not retried on every press after a failure", async () => {
      onEdit(() => new Response("{}", { status: 403 }));
      await press();
      await press();
      expect(edits()).toHaveLength(1);
      h.advance(3600);
      h.state.respond = defaultRespond;
      await press();
      expect(edits()).toHaveLength(2);
    });

    it("are left alone when they are copies published to another server", async () => {
      await press(undefined, { guild: OTHER_GUILD }, { flags: 2 });
      expect(edits()).toHaveLength(0);
      expect(await panels()).toHaveLength(0);
    });
  });
});

describe("pausing a gate", () => {
  it("stops new attempts, including for-fun ones, until it is resumed", async () => {
    await post();
    const paused = text(await act("pause"));
    expect(paused).toContain("admin:resume");
    expect(edits()[0]!.body.embeds[0].description).toContain("paused");
    expect(edits()[0]!.body.components[0].components[0].disabled).toBe(false);
    for (const who of [{}, { roles: [ROLE] }]) expect(text(await h.start(who))).toContain("quiz is paused");
    expect(await sessions()).toHaveLength(0);
    expect(text(await act("preview"))).toContain("Question 1 / 2");

    expect(text(await act("resume"))).toContain("admin:pause");
    expect(edits().at(-1)!.body.embeds[0].description).not.toContain("paused");
    expect(text(await h.start())).toContain("Question 1 / 2");
  });

  it("lets members resume, finish and get the role", async () => {
    await h.answer(await h.start(), true);
    h.advance(1);
    await act("pause");
    const resumed = await h.start();
    expect(resumed.data.content).toContain("Picking up");
    expect(text(await h.finish(resumed, true))).toContain("You have been given");
  });

  it("keeps recovery of a failed grant working, and explains a failure honestly", async () => {
    const other = { user: "200000000000000002" };
    const first = await h.start(other);
    await passWithoutRole();
    await act("pause");
    expect(text(await h.start())).toContain("You have been given");
    expect(text(await h.finish(first, false, other))).toContain("can't try again until it is resumed");
  });

  it("does not create an attempt when the gate is paused or changed after it was read", async () => {
    const db = createDb(h.d1);
    const ctx = { db, now: () => h.state.now, rng: Math.random };
    const participant = { guildId: GUILD, userId: USER };
    const stale = (await db.query.gates.findFirst())!;
    await pauseGate(db, stale, h.state.now);
    await expect(startGateSession(ctx, participant, stale)).rejects.toThrow("paused");
    await expect(startPractice(ctx, participant, stale)).rejects.toThrow("paused");
    await act("resume");
    await updateGate(db, stale, { requiredRoleId: REQUIRED }, h.state.now);
    await expect(startGateSession(ctx, participant, stale)).rejects.toThrow("just changed");
    await expect(startPractice(ctx, participant, stale)).rejects.toThrow("just changed");
    expect(await sessions()).toHaveLength(0);
  });

  it("can be paused by an administrator even if the role is dangerous, but not resumed", async () => {
    h.state.respond = (url) => (/\/roles\/\d+$/.test(url) ? Response.json({ permissions: "8" }) : defaultRespond(url));
    expect(text(await act("pause"))).toContain("permissions that you do not have");
    expect(text(await act("pause", { who: { permissions: "8" } }))).toContain("Paused");
    expect(text(await act("resume", { who: { permissions: "8" } }))).toContain("cannot give out a role");
    expect(text(await act("resume", { who: { permissions: "0" } }))).toContain("Manage Server");
    expect(text(await act("resume", { who: { guild: OTHER_GUILD } }))).toContain("not found");
    expect(text(await h.start())).toContain("quiz is paused");
  });
});

describe("required role", () => {
  it("is set and cleared from the settings and shown on the panel", async () => {
    await post();
    const screen = await setRequired([REQUIRED]);
    expect(screen.data.components).toHaveLength(5);
    expect(edits()[0]!.body.embeds[0].description).toContain(`need to take it:** <@&${REQUIRED}>`);
    expect(text(await h.start())).toContain(`You need the <@&${REQUIRED}> role`);
    expect(text(await h.start({ roles: [ROLE] }))).toContain(`You need the <@&${REQUIRED}> role`);
    expect(await sessions()).toHaveLength(0);
    expect(text(await h.finish(await h.start(has), true, has))).toContain("You have been given");

    await setRequired([]);
    expect(edits().at(-1)!.body.embeds[0].description).not.toContain(REQUIRED);
    expect(text(await h.start({ user: "200000000000000002" }))).toContain("Question 1 / 2");
  });

  it("cannot be @everyone or the role that the gate gives out", async () => {
    expect(text(await setRequired([GUILD]))).toContain("cannot choose @everyone");
    expect(text(await setRequired([ROLE]))).toContain("must be different");
    await h.createGate({ requiredRoleId: REQUIRED });
    const resolved = { roles: { [REQUIRED]: { id: REQUIRED, managed: false, permissions: "0" } } };
    const edit = await h.submit(`admin:edit:${await h.gateId()}`, { title: "Gate", description: "", role: [REQUIRED] }, resolved);
    expect(text(edit)).toContain("must be different");
    expect(await h.d1.prepare("SELECT role_id FROM gates").first("role_id")).toBe(ROLE);
  });

  it("is checked on every answer without losing progress", async () => {
    await h.createGate({ requiredRoleId: REQUIRED });
    const second = await h.answer(await h.start(has), true, has);
    const refused = await h.answer(second, true);
    expect(refused.type).toBe(4);
    expect(text(refused)).toContain("was not counted");
    expect((await sessions())[0]).toMatchObject({ status: "in_progress", current_index: 1 });
    expect(h.grants()).toHaveLength(0);
    const check = await h.answer(second, true, has);
    const unsubmitted = await h.submitQuiz(check);
    expect(unsubmitted.type).toBe(4);
    expect(text(unsubmitted)).toContain("were not submitted");
    expect((await sessions())[0]).toMatchObject({ status: "in_progress", current_index: 2 });
    expect(h.grants()).toHaveLength(0);
    expect(text(await h.submitQuiz(check, has))).toContain("You have been given");
  });

  it("is checked when a grant is retried, even if it was set after the pass", async () => {
    const retry = await passWithoutRole();
    await h.createGate({ requiredRoleId: REQUIRED });
    const review = `quiz:review:${(await sessions())[0]!.id}:0`;
    for (const press of [() => h.click(retry), () => h.start(), () => h.click(review)]) {
      const reply = text(await press());
      expect(reply).toContain(`You need the <@&${REQUIRED}> role to get it`);
      expect(reply).toContain(retry);
    }
    expect(h.grants()).toHaveLength(0);
    expect((await sessions())[0]).toMatchObject({ grant_status: "pending", grant_claimed_at: null });
    expect(text(await h.click(retry, has))).toContain("You have been given");
    expect(h.grants()).toHaveLength(1);
  });

  it("does not apply to admin previews", async () => {
    await h.createGate({ requiredRoleId: REQUIRED, rules: rules("builtin:math=1") });
    expect(text(await h.finish(await act("preview"), true, { permissions: MANAGE_GUILD }))).toContain("🎉 Passed");
  });

  it("must still exist when a panel is posted", async () => {
    await h.createGate({ requiredRoleId: REQUIRED });
    expect(text(await post())).toContain("no longer exists, so nobody can take it");
    expect(await panels()).toHaveLength(0);
    const setup = { guildId: GUILD, roles: [...guildRoles(), { id: REQUIRED, position: 0, managed: false, permissions: "0" }] as any[], botRoleIds: ["300000000000000009"] };
    expect(diagnoseRoles(setup, { grant: [ROLE], remove: [] }, REQUIRED)).toEqual([]);
  });
});
