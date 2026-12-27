import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { categoryKey } from "../src/quiz/rules";
import { CHANNEL, createHarness, GUILD, guildRoles, defaultRespond, OTHER_GUILD, question, ROLE, rules, type Harness } from "./helpers";

let h: Harness;
beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h = await createHarness();
});
afterAll(() => h.dispose());

const NEW_ROLE = "300000000000000002";
const REMOVED = "300000000000000003";
const EXTRA = "300000000000000004";
const ADMIN = { permissions: "8" };
const plain = (id: string) => ({ id, position: 1, managed: false, permissions: "0" });
const resolved = { roles: Object.fromEntries([ROLE, NEW_ROLE, REMOVED].map((id) => [id, plain(id)])) };

const text = (message: any): string => JSON.stringify(message.data);
const components = (message: any): any[] => (message.data.components ?? []).flatMap((r: any) => r.components);
const labels = (message: any) => components(message).map((c) => c.label).filter(Boolean);
const title = (message: any): string => message.data.embeds[0].title;
const chosen = (message: any): string[] =>
  components(message).flatMap((c) => c.options ?? []).filter((o: any) => o.default).map((o: any) => o.label);
const gate = () => h.d1.prepare("SELECT * FROM gates").first<Record<string, any>>();
const savedRules = async () => JSON.parse((await gate())!.rules_json);

/** 画面にあるボタンを、表示名で押す */
const press = (screen: any, label: string, who = {}) => {
  const target = components(screen).find((c) => c.label?.startsWith(label));
  if (!target) throw new Error(`No "${label}" button: ${labels(screen).join(", ")}`);
  expect(target.disabled, label).not.toBe(true);
  return h.admin(target.custom_id, { who });
};
/** 画面にあるメニューを、custom_id の操作名で選ぶ */
const pick = (screen: any, action: string, values: string[], options: { who?: object; data?: object } = {}) => {
  const target = components(screen).find((c) => c.custom_id.split(":")[1] === action);
  if (!target) throw new Error(`No "${action}" menu`);
  return h.admin(target.custom_id, { values, ...options });
};
const setCount = async (screen: any, category: string, count: string) =>
  pick(await pick(screen, "category", [await categoryKey({ source: "builtin", category })]), "count", [count]);
const chooseRole = (screen: any, action: string, id: string) =>
  pick(screen, action, [id], { data: { component_type: 6, resolved: { roles: { [id]: plain(id) } } } });
const post = (screen: any) =>
  pick(screen, "channel", [CHANNEL], { data: { component_type: 8, resolved: { channels: { [CHANNEL]: { id: CHANNEL, permissions: "3072" } } } } });
const saveProfile = (modal: any, fields: object = {}, who = {}) =>
  h.submit(modal.data.custom_id, { title: "Gate", description: "", role: [ROLE], remove: [], ...fields }, resolved, who);
const create = () => h.submit("admin:new", { title: "Gate", description: "first text", role: [ROLE], remove: [] }, resolved);

beforeEach(async () => {
  await h.reset();
  h.state.respond = (url, method) =>
    url.endsWith("/roles") ? Response.json([...guildRoles(), ...[NEW_ROLE, REMOVED, EXTRA].map(plain)]) : defaultRespond(url, method);
  await h.seed([question("1"), question("2"), question("3", "physics"), question("4", "physics")]);
});

describe("creating a gate step by step", () => {
  it("goes back to every step without losing what was entered, and posts the panel", async () => {
    // Questions
    let screen = await create();
    expect(title(screen)).toBe("Step 2 of 4 · Questions: Gate");
    expect(components(screen).find((c) => c.label === "Next: Quiz settings").disabled).toBe(true);
    const id = await h.gateId();
    const counts = await pick(screen, "category", [await categoryKey({ source: "builtin", category: "math" })]);
    expect(title(await press(counts, "Back to categories"))).toContain("Step 2 of 4");
    screen = await pick(counts, "count", ["2"]);
    screen = await setCount(screen, "physics", "1");
    expect(text(screen)).toContain("3 / 50");

    // Quiz settings とそのサブ画面
    screen = await press(screen, "Next: Quiz settings");
    expect(title(screen)).toBe("Step 3 of 4 · Quiz settings: Gate");
    screen = await pick(await press(screen, "Pass condition"), "pass", ["80"]);
    expect(chosen(screen)).toEqual(["At least 80% correct"]);
    const modal = await press(screen, "Enter a number");
    screen = await press(await h.submit(modal.data.custom_id, { threshold: "2" }), "Back");
    expect(title(screen)).toContain("Step 3 of 4");
    screen = await press(await pick(await press(screen, "Time limit"), "set-time-limit", ["600"]), "Back");
    expect(title(screen)).toContain("Step 3 of 4");
    let failure = await press(screen, "On failure");
    failure = await pick(failure, "fail-action", ["role"]);
    expect(text(failure)).toContain("Now choose the roles");
    screen = await press(await chooseRole(failure, "fail-roles", REMOVED), "Back");
    screen = await pick(screen, "cooldown", ["3600"]);
    screen = await pick(screen, "flags", ["shuffleChoices"]);
    screen = await chooseRole(screen, "required", EXTRA);
    expect(title(screen)).toContain("Step 3 of 4");
    expect(labels(screen).slice(0, 3)).toEqual(["Pass condition: At least 2 correct answers", "Time limit: 10 minutes", "On failure: Give 1 role"]);

    // Questions に戻って変更・削除
    screen = await press(screen, "Back: Questions");
    expect(text(screen)).toContain("Math (Built-in): 2 questions");
    const again = await pick(screen, "category", [await categoryKey({ source: "builtin", category: "math" })]);
    expect(chosen(again)).toEqual(["2 questions (all)"]);
    screen = await setCount(screen, "math", "0");
    screen = await setCount(screen, "physics", "2");
    expect(await savedRules()).toEqual(rules("builtin:physics=2"));

    // Title & roles に戻って変更し、元の画面に戻る
    const form = await press(screen, "Back: Title & roles");
    expect(form.type).toBe(9);
    expect(form.data.components.map((c: any) => c.component.value ?? c.component.default_values?.[0].id)).toEqual(["Gate", "first text", ROLE, undefined]);
    screen = await saveProfile(form, { title: "Renamed", description: "new text", role: [NEW_ROLE] });
    expect(screen.type).toBe(6);
    expect(title(screen)).toBe("Step 2 of 4 · Questions: Renamed");
    expect(text(screen)).toContain(`<@&${NEW_ROLE}>`);
    screen = await press(screen, "Next: Quiz settings");
    screen = await saveProfile(await press(screen, "Title & roles"), { title: "Renamed again", description: "new text", role: [NEW_ROLE] });
    expect(title(screen)).toBe("Step 3 of 4 · Quiz settings: Renamed again");

    // Review
    screen = await press(screen, "Next: Review");
    const review = [
      "Step 4 of 4",
      "Title: Renamed again",
      "new text",
      `Role to grant: <@&${NEW_ROLE}>`,
      `Required role: <@&${EXTRA}>`,
      "Pass condition: At least 2 correct answers",
      `On failure: Give <@&${REMOVED}>`,
      "Retry cooldown: 1 hour",
      "Time limit: 10 minutes",
      "Options: Shuffle choice order",
      "Questions: 2 in total",
      "Physics (Built-in): 2 questions",
    ];
    for (const line of review) expect(text(screen)).toContain(line);
    expect(title(await press(screen, "Questions"))).toContain("Step 2 of 4");
    expect(title(await press(screen, "Quiz settings"))).toContain("Step 3 of 4");
    screen = await saveProfile(await press(screen, "Title & roles"), { title: "Final", description: "new text", role: [NEW_ROLE] });
    expect(title(screen)).toBe("Step 4 of 4 · Review & post: Final");

    // 投稿
    screen = await press(screen, "Post start panel");
    expect(title(await press(screen, "Back: Review"))).toContain("Step 4 of 4");
    const done = await post(screen);
    expect(text(done)).toContain("Posted the start panel");
    expect(title(done)).toBe("Final");
    expect(labels(done)).not.toContain("Continue setup");
    expect(await gate()).toMatchObject({
      id,
      title: "Final",
      description: "new text",
      role_id: NEW_ROLE,
      pass_type: "count",
      pass_threshold: 2,
      time_limit_seconds: 600,
      cooldown_seconds: 3600,
      fail_action: "role",
      required_role_id: EXTRA,
    });
  });

  it("can be finished without posting, or closed and continued from the gate's own screen", async () => {
    let screen = await press(await create(), "Finish later");
    const id = await h.gateId();
    expect(title(screen)).toBe("Gate");
    // 出題内容が空の下書きは、Questions から続ける
    screen = await press(await h.admin("admin:open", { values: [id] }), "Continue setup");
    expect(title(screen)).toContain("Step 2 of 4");
    await setCount(screen, "math", "2");
    screen = await press(await h.admin(`admin:gate:${id}`), "Continue setup");
    expect(title(screen)).toContain("Step 4 of 4");
    screen = await press(screen, "Finish");
    // 通常の管理画面からの操作は、作成中の画面に移らない
    expect(title(await press(screen, "Quiz settings"))).toBe("Quiz settings: Gate");
    expect(title(await press(await press(await press(screen, "Quiz settings"), "Pass condition"), "Back"))).toBe("Quiz settings: Gate");
    expect(title(await saveProfile(await press(screen, "Title & roles"), { title: "Renamed" }))).toBe("Renamed");
    expect(text(await post(await press(screen, "Post start panel")))).toContain("Posted the start panel");
  });

  it("does not go past Questions while no questions are set, even from an old screen", async () => {
    const screen = await setCount(await create(), "math", "2");
    const id = await h.gateId();
    const settings = await press(screen, "Next: Quiz settings");
    await setCount(screen, "math", "0");
    expect(title(await press(settings, "Next: Review"))).toContain("Step 2 of 4");
    expect(title(await press(screen, "Next: Quiz settings"))).toContain("Step 2 of 4");
    expect(text(await post(await h.admin(`setup:post:${id}`)))).toContain("Set up **Questions** first");
  });

  it("shows problems on the review and refuses to post", async () => {
    await h.createGate({ rules: rules("builtin:math=2, builtin:gone=1"), passType: "count", passThreshold: 5 });
    const screen = await h.admin(`setup:review:${await h.gateId()}`);
    expect(text(screen)).toContain("Not enough questions");
    expect(text(screen)).toContain("Nobody can pass");
    expect(text(await post(await press(screen, "Post start panel")))).toContain("was not posted");
  });

  it("stays within Discord's limits on every screen", async () => {
    const long = (i: number) => `${"x".repeat(180)}${String(i).padStart(2, "0")}`;
    await h.seed(Array.from({ length: 30 }, (_, i) => question(`l${i}`, long(i))), { slug: "long" });
    const ids = Array.from({ length: 5 }, (_, i) => `30000000000000010${i}`);
    await h.createGate({
      title: "t".repeat(100),
      description: "d".repeat(2000),
      extraRoleIds: ids.slice(1),
      removeRoleIds: ids.map((id) => id.replace("3", "5")),
      failAction: "role",
      failRoleIds: ids,
      requiredRoleId: EXTRA,
      passType: "count",
      passThreshold: 50,
      timeLimitSeconds: 3600,
      showExplanations: true,
      rules: Array.from({ length: 20 }, (_, i) => ({ source: "builtin" as const, category: long(i), count: 2 })),
    });
    const id = await h.gateId();
    const key = await categoryKey({ source: "builtin", category: long(0) });
    const screens = [
      ...["rules", "conditions", "pass-screen", "time-limit", "fail-screen", "review", "post"].map((action) => h.admin(`setup:${action}:${id}`)),
      h.admin(`setup:rules:${id}:1`),
      h.admin(`setup:category:${id}`, { values: [key] }),
    ];
    for (const screen of await Promise.all(screens)) {
      expect(screen.data.components.length).toBeLessThanOrEqual(5);
      for (const { components: items } of screen.data.components) expect(items.length).toBeLessThanOrEqual(5);
      const customIds = components(screen).map((c) => c.custom_id);
      expect(new Set(customIds).size).toBe(customIds.length);
      for (const customId of customIds) {
        expect(customId.length).toBeLessThanOrEqual(100);
        // 作成の流れから外れるのは、作成を終えるボタンだけ
        if (!customId.startsWith("setup:")) expect(customId).toBe(`admin:gate:${id}`);
      }
      for (const label of labels(screen)) expect(label.length).toBeLessThanOrEqual(80);
      const size = screen.data.embeds.reduce((sum: number, e: any) => sum + e.title.length + e.description.length, 0);
      expect(size).toBeLessThanOrEqual(6000);
      expect(screen.data.embeds[0].description).not.toMatch(/…and \d+ more/);
    }
    const { data } = await h.admin(`setup:edit:${id}:conditions`);
    expect(data.custom_id.length).toBeLessThanOrEqual(100);
  });
});

describe("safety while creating a gate", () => {
  it("does not overwrite changes made after a form was opened", async () => {
    const screen = await press(await setCount(await create(), "math", "2"), "Next: Quiz settings");
    const profile = await press(screen, "Title & roles");
    const threshold = await press(await press(screen, "Pass condition"), "Enter a percentage");
    await pick(screen, "cooldown", ["0"]);
    expect(text(await saveProfile(profile, { title: "Stale" }))).toContain("changed by someone else");
    expect(text(await h.submit(threshold.data.custom_id, { threshold: "50" }))).toContain("changed by someone else");
    expect(await gate()).toMatchObject({ title: "Gate", pass_type: "all", cooldown_seconds: 0 });
  });

  it("checks permissions and the server for every action", async () => {
    const screen = await setCount(await create(), "math", "2");
    const id = await h.gateId();
    const before = await gate();
    const form = await press(screen, "Back: Title & roles");
    for (const [who, message] of [
      [{ permissions: "0" }, "Manage Server"],
      [{ guild: OTHER_GUILD }, "not found"],
    ] as const) {
      for (const action of ["rules", "conditions", "review", "post", "edit", "pass-screen", "preview"]) {
        expect(text(await h.admin(`setup:${action}:${id}`, { who })), action).toContain(message);
      }
      expect(text(await h.admin(`setup:cooldown:${id}`, { values: ["0"], who }))).toContain(message);
      expect(text(await saveProfile(form, { title: "x" }, who))).toContain(message);
    }
    // 管理者だけができる変更
    expect(text(await h.admin(`setup:fail-action:${id}`, { values: ["ban"] }))).toContain("dministrator");
    expect(text(await saveProfile(form, { remove: [REMOVED] }))).toContain("Administrator permission");
    expect(await gate()).toEqual(before);
    expect(title(await saveProfile(form, { remove: [REMOVED] }, ADMIN))).toContain("Step 2 of 4");
    expect(JSON.parse((await gate())!.remove_role_ids_json)).toEqual([REMOVED]);
    expect((await gate())!.guild_id).toBe(GUILD);
  });

  it("rejects made-up steps without saving", async () => {
    await create();
    const id = await h.gateId();
    expect(text(await h.admin(`setup:edit:${id}:other`))).toContain("no longer supported");
    expect(text(await h.submit(`setup:edit:${id}:1:other`, { title: "x", description: "", role: [ROLE] }, resolved))).toContain("no longer supported");
    expect((await gate())!.title).toBe("Gate");
  });
});
