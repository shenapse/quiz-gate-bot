import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnoseRoles } from "../src/discord/role-diagnosis";
import {
  BOT,
  BOT_ROLE,
  createHarness,
  defaultRespond,
  GUILD,
  guildRoles,
  isWebhook,
  OTHER_GUILD,
  question,
  ROLE,
  rules,
  USER,
  type Harness,
} from "./helpers";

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

const NEW_ROLE = "300000000000000002";
const EPHEMERAL = 64;
const text = (message: any): string => JSON.stringify(message.data);
const sessions = async () =>
  (await h.d1.prepare("SELECT * FROM quiz_sessions ORDER BY started_at, rowid").all<Record<string, any>>()).results;
const isGrant = (url: string) => /\/members\/\d+\/roles\/\d+$/.test(url);
/** ロールの付与だけを、指定した応答にする */
const onGrant = (respond: () => Response | Promise<Response>) => {
  h.state.respond = (url) => (isGrant(url) ? respond() : defaultRespond(url));
};
const failGrant = () => onGrant(() => Response.json({ code: 50013 }, { status: 403 }));
const pass = async () => h.finish(await h.start(), true);
/** 付与に失敗した後、設定が直った状態にする */
const passWithoutRole = async () => {
  failGrant();
  const failed = await pass();
  h.state.respond = defaultRespond;
  h.state.requests = [];
  return failed;
};

describe("getting the role after a failed grant", () => {
  it("retries from the start panel without retaking the quiz", async () => {
    const failed = await passWithoutRole();
    expect(text(failed)).toContain("You won't have to take the quiz again");
    expect((await sessions())[0]).toMatchObject({ status: "passed", grant_status: "pending", grant_claimed_at: null });

    // もう一度失敗しても、さらに再試行できる
    failGrant();
    expect(text(await h.start())).toContain("quiz:grant:");
    h.state.respond = defaultRespond;
    h.state.requests = [];
    const granted = await h.start();
    expect(granted).toMatchObject({ type: 5, data: { flags: EPHEMERAL } });
    expect(text(granted)).toContain("You already passed this quiz");
    expect(text(granted)).toContain(`You have been given <@&${ROLE}>`);
    expect(h.grants()).toHaveLength(1);
    expect((await sessions()).map((s) => s.grant_status)).toEqual(["granted"]);
  });

  it("still works after changes that keep the role, and re-checks the role's permissions", async () => {
    await passWithoutRole();
    h.advance(1);
    await h.createGate({ title: "Changed", rules: rules("builtin:math=1") });
    h.state.respond = (url) => (/\/roles\/\d+$/.test(url) ? Response.json({ permissions: "8" }) : defaultRespond(url));
    expect(text(await h.start())).toContain("the bot can't give it out");
    expect(h.grants()).toHaveLength(0);
    h.state.respond = defaultRespond;
    expect(text(await h.start())).toContain("You have been given");
  });

  it("belongs to the member, server and role it was earned for", async () => {
    await passWithoutRole();
    const id = (await sessions())[0]!.id;
    for (const who of [{ user: "200000000000000002" }, { guild: OTHER_GUILD }]) {
      expect(text(await h.click(`quiz:grant:${id}`, who))).toContain("attempt has ended");
    }
    expect(text(await h.start({ user: "200000000000000002" }))).toContain("Question 1 / 2");
    await h.createGate({ roleId: NEW_ROLE });
    expect(text(await h.start())).toContain("Question 1 / 2");
    expect(h.grants()).toHaveLength(0);
  });

  it("never gives a removed role back for a pass that was already used", async () => {
    const failed = await passWithoutRole();
    const retry = failed.data.components.at(-1).components[0].custom_id;
    await h.start();
    h.state.requests = [];

    // 付与後に手動で剥奪された状態
    for (const id of [retry, `quiz:review:${(await sessions())[0]!.id}:0`]) {
      const result = text(await h.click(id));
      expect(result).toContain("can't be used again");
      expect(result).not.toContain("quiz:grant");
    }
    expect(text(await h.start())).toContain("Question 1 / 2");
    expect(h.grants()).toHaveLength(0);
  });

  it("uses up a pending pass when the member turns out to have the role", async () => {
    for (const see of [
      () => h.start({ roles: [ROLE] }),
      async () => h.click(`quiz:review:${(await sessions())[0]!.id}:0`, { roles: [ROLE] }),
    ]) {
      await h.d1.prepare("DELETE FROM quiz_sessions").run();
      await passWithoutRole();
      await see();
      expect((await sessions())[0]!.grant_status).toBe("granted");
      expect(text(await h.start())).toContain("Question 1 / 2");
      expect(h.grants()).toHaveLength(0);
    }
  });

  it("closes older pending passes once a newer one has been used", async () => {
    await passWithoutRole();
    h.advance(1);
    await h.createGate({ roleId: NEW_ROLE });
    h.advance(1);
    expect(text(await pass())).toContain(`You have been given <@&${NEW_ROLE}>`);
    expect((await sessions()).map((s) => s.grant_status)).toEqual([null, "granted"]);

    await h.createGate({ roleId: ROLE });
    h.state.requests = [];
    expect(text(await h.start())).toContain("Question 1 / 2");
    expect(text(await h.click(`quiz:grant:${(await sessions())[0]!.id}`))).toContain("can't be used to get a role");
    expect(h.grants()).toHaveLength(0);
  });

  it("does not use passes from before grants were recorded", async () => {
    await passWithoutRole();
    await h.d1.prepare("UPDATE quiz_sessions SET grant_status = NULL").run();
    const review = `quiz:review:${(await sessions())[0]!.id}:0`;
    expect(text(await h.click(review))).toContain("too old");
    expect(text(await h.click(review, { roles: [ROLE] }))).toContain("You have been given");
    expect(text(await h.start())).toContain("Question 1 / 2");
    expect(h.grants()).toHaveLength(0);
  });

  it("runs one grant at a time and recovers from one that was cut off", async () => {
    await passWithoutRole();
    const replies = await Promise.all([h.start(), h.start(), h.start()]);
    expect(h.grants()).toHaveLength(1);
    expect(replies.some((reply) => text(reply).includes("You have been given"))).toBe(true);

    await h.d1.prepare("DELETE FROM quiz_sessions").run();
    await passWithoutRole();
    await h.d1.prepare("UPDATE quiz_sessions SET grant_claimed_at = ?").bind(h.state.now.getTime()).run();
    expect(text(await h.start())).toContain("already giving it to you");
    expect(h.grants()).toHaveLength(0);
    h.advance(60);
    expect(text(await h.start())).toContain("You have been given");
  });

  it("tells the member it worked even if the result could not be recorded", async () => {
    await passWithoutRole();
    await h.d1
      .prepare("CREATE TRIGGER broken BEFORE UPDATE ON quiz_sessions WHEN NEW.grant_status = 'granted' BEGIN SELECT RAISE(ABORT, 'down'); END")
      .run();
    try {
      expect(text(await h.start())).toContain("You have been given");
    } finally {
      await h.d1.prepare("DROP TRIGGER broken").run();
    }
    expect(h.state.sleeps).toEqual([200, 400]);
    // 次に操作したときに記録される
    await h.start({ roles: [ROLE] });
    expect((await sessions())[0]!.grant_status).toBe("granted");
  });
});

describe("temporary Discord failures", () => {
  const sequence = (...responses: (() => Response)[]) => {
    let i = 0;
    return () => responses[Math.min(i++, responses.length - 1)]!();
  };
  const ok = () => new Response(null, { status: 204 });
  const status = (code: number, headers = {}) => () => new Response("{}", { status: code, headers });
  const unreachable = () => {
    throw new TypeError("network");
  };

  it("acknowledges the submission before granting", async () => {
    const check = await h.answer(await h.answer(await h.start(), true), true);
    let release = () => {};
    onGrant(() => new Promise((resolve) => (release = () => resolve(ok()))));
    const finished = h.submitQuiz(check);
    await vi.waitFor(() => expect(h.grants()).toHaveLength(1));
    // 付与が終わる前から、合格と未付与が残っている
    expect((await sessions())[0]).toMatchObject({ status: "passed", grant_status: "pending" });
    release();
    expect(await finished).toMatchObject({ type: 6 });
  });

  it("waits as long as Discord asks, then succeeds", async () => {
    onGrant(sequence(status(429, { "Retry-After": "2" }), status(503), ok));
    expect(text(await pass())).toContain("You have been given");
    expect(h.grants()).toHaveLength(3);
    expect(h.state.sleeps).toEqual([2000, 600]);
  });

  it("gives up after a limited number of attempts or when the wait is too long", async () => {
    onGrant(status(429, { "Retry-After": "0" }));
    expect(text(await pass())).toContain("Discord is busy");
    expect(h.grants()).toHaveLength(3);

    h.state.requests = [];
    h.state.sleeps = [];
    onGrant(status(429, { "Retry-After": "60" }));
    expect(text(await h.start())).toContain("Discord is busy");
    expect(h.grants()).toHaveLength(1);
    expect(h.state.sleeps).toEqual([]);

    onGrant(unreachable);
    expect(text(await h.start())).toContain("could not be reached");
    expect((await sessions())[0]).toMatchObject({ grant_status: "pending", grant_claimed_at: null });
  });

  it("does not retry errors that will not go away", async () => {
    failGrant();
    await pass();
    expect(h.grants()).toHaveLength(1);
    expect(h.state.sleeps).toEqual([]);
  });

  it("checks whether a grant with an unknown outcome went through", async () => {
    let held = [ROLE];
    h.state.respond = (url) =>
      isGrant(url) ? unreachable() : url.endsWith(`/members/${USER}`) ? Response.json({ roles: held }) : defaultRespond(url);
    expect(text(await pass())).toContain("You have been given");
    expect((await sessions())[0]!.grant_status).toBe("granted");

    held = [];
    expect(text(await pass())).toContain("could not be reached");
    expect((await sessions()).at(-1)!.grant_status).toBe("pending");
  });

  it("retries showing the result if it arrives before the acknowledgement", async () => {
    let edits = 0;
    h.state.respond = (url) => (isWebhook(url) && edits++ === 0 ? Response.json({ code: 10015 }, { status: 404 }) : defaultRespond(url));
    expect(text(await pass())).toContain("You have been given");
    expect(edits).toBe(2);
    expect(h.grants()).toHaveLength(1);
  });
});

describe("role diagnosis", () => {
  const codes = (roles: any[], botRoleIds = [BOT_ROLE]) => diagnoseRoles({ guildId: GUILD, roles, botRoleIds }, { grant: [ROLE], remove: [] }).map((i) => i.code);

  it("accepts a role below the bot, with Manage Roles from any of its roles", () => {
    expect(codes(guildRoles())).toEqual([]);
    expect(codes(guildRoles({ bot: { permissions: "8" } }))).toEqual([]);
    const [everyone, ...others] = guildRoles({ bot: { permissions: "0" } });
    expect(codes([{ ...everyone, permissions: "268435456" }, ...others])).toEqual([]);
    expect(codes(guildRoles({ bot: { permissions: "0" } }))).toEqual(["bot_lacks_manage_roles"]);
  });

  it("requires the bot's role to be above, even for administrators", () => {
    expect(codes(guildRoles({ target: { position: 3 }, bot: { permissions: "8" } }))).toEqual(["bot_role_too_low"]);
    // 同じ position では id の小さいほうが上
    expect(codes(guildRoles({ target: { position: 2 } }))).toEqual(["bot_role_too_low"]);
    expect(codes(guildRoles(), [])).toEqual(["bot_role_too_low", "bot_lacks_manage_roles"]);
  });

  it("reports roles that are missing, managed or dangerous", () => {
    expect(codes(guildRoles().filter((r) => r.id !== ROLE))).toEqual(["role_missing"]);
    expect(codes(guildRoles({ target: { managed: true } }))).toEqual(["role_not_assignable"]);
    expect(codes(guildRoles({ target: { permissions: "8", position: 5 } }))).toEqual(["role_dangerous", "bot_role_too_low"]);
  });
});

describe("posting a start panel", () => {
  const CHANNEL = "400000000000000001";
  const post = async (channel = CHANNEL, who = {}) =>
    h.admin(`admin:channel:${await h.gateId()}`, {
      who,
      values: [channel],
      data: { component_type: 8, resolved: { channels: { [channel]: { id: channel, permissions: "3072" } } } },
    });
  const posts = () => h.state.requests.filter((r) => r.url.includes("/channels/"));
  const respondPost = (respond: () => Response) => {
    h.state.respond = (url) => (url.includes("/channels/") ? respond() : defaultRespond(url));
  };

  it("lists every problem with its fix instead of posting", async () => {
    h.state.respond = (url) =>
      url.endsWith("/roles")
        ? Response.json(guildRoles({ target: { position: 5, permissions: "8" }, bot: { permissions: "0" } }))
        : defaultRespond(url);
    const reply = await post(undefined, { permissions: "8" });
    expect(reply).toMatchObject({ type: 6 });
    for (const part of ["was not posted", "admin or moderation permissions", "drag the bot's role above", "turn on **Manage Roles**"]) {
      expect(text(reply)).toContain(part);
    }
    expect(posts()).toHaveLength(0);
    // 操作中の画面は書き換えず、本人だけに見えるメッセージで伝える
    const shown = h.state.requests.at(-1)!;
    expect(shown.method).toBe("POST");
    expect(JSON.parse(shown.init!.body as string).flags).toBe(EPHEMERAL);

    // 直せばすぐに投稿できる
    h.state.respond = defaultRespond;
    expect(text(await post())).toContain("Posted the start panel");
    expect(h.state.requests.some((r) => r.url.endsWith(`/guilds/${GUILD}/members/${BOT}`))).toBe(true);
  });

  it("does not post when the check itself fails or the gate changes meanwhile", async () => {
    h.state.respond = (url) => (url.endsWith("/users/@me") ? new Response("", { status: 500 }) : defaultRespond(url));
    expect(text(await post())).toContain("Could not check");
    h.state.respond = async (url) => {
      if (url.endsWith("/users/@me")) await h.createGate({ roleId: NEW_ROLE });
      return defaultRespond(url);
    };
    expect(text(await post())).toContain("changed or deleted by someone else");
    expect(posts()).toHaveLength(0);
  });

  it("posts once for repeated clicks, but allows other channels and later reposts", async () => {
    const replies = await Promise.all([post(), post()]);
    expect(posts()).toHaveLength(1);
    expect(replies.filter((r) => text(r).includes("Posted the start panel"))).toHaveLength(1);
    expect(replies.filter((r) => text(r).includes("just posted"))).toHaveLength(1);
    await post("400000000000000002");
    expect(posts()).toHaveLength(2);
    h.advance(30);
    await post();
    expect(posts()).toHaveLength(3);
  });

  it("retries with the same nonce so that Discord drops duplicates", async () => {
    let calls = 0;
    respondPost(() => new Response("{}", { status: calls++ === 0 ? 502 : 200 }));
    expect(text(await post())).toContain("Posted the start panel");
    const bodies = posts().map((r) => JSON.parse(r.init!.body as string));
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ enforce_nonce: true, nonce: bodies[1].nonce });
    expect(bodies[0].nonce.length).toBeLessThanOrEqual(25);
  });

  it("allows an immediate retry only when nothing was posted for certain", async () => {
    respondPost(() => new Response("{}", { status: 403 }));
    expect(text(await post())).toContain("Send Messages");
    respondPost(() => new Response("{}", { status: 500 }));
    expect(text(await post())).toContain("Could not confirm");
    h.state.respond = defaultRespond;
    h.state.requests = [];
    expect(text(await post())).toContain("just posted");
    expect(posts()).toHaveLength(0);
  });
});
