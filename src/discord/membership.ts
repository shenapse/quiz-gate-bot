import { isId } from "./presence";
import { describeResponse, get, type HttpContext } from "./rest";

/*
 * Bot が参加しているサーバーの確認。
 * サーバーのデータをすべて削除する根拠になるため、退出したと確かに言えるときだけ「不参加」とし、それ以外はすべて「不明」とする。
 * 一覧にないことだけ、個別の照会の結果だけでは判断せず、呼び出し側で両方を組み合わせる。
 */

/** 1ページのサーバーの数。Discord の上限 */
export const GUILD_PAGE_SIZE = 200;
const UNKNOWN_GUILD = 10004;
const MISSING_ACCESS = 50001;

async function read(ctx: HttpContext, path: string): Promise<unknown> {
  const response = await get(ctx, path);
  if (!response.ok) throw new Error(`${path.split("?")[0]}: HTTP ${response.status}`);
  return response.json();
}

/**
 * Bot のトークンが、インタラクションを受け取っているアプリのものであることを確かめる。違えば例外を投げる。
 * 別の Bot のトークンを設定すると、すべてのサーバーから退出したように見えるため。
 */
export async function verifyApplication(ctx: HttpContext): Promise<void> {
  const application = (await read(ctx, "/applications/@me")) as { verify_key?: unknown } | null;
  const key = application?.verify_key;
  if (typeof key !== "string" || !/^[0-9a-f]{64}$/i.test(key)) throw new Error("Discord returned an invalid application");
  if (key.toLowerCase() !== ctx.env.DISCORD_PUBLIC_KEY.toLowerCase()) {
    throw new Error("DISCORD_BOT_TOKEN and DISCORD_PUBLIC_KEY belong to different applications");
  }
}

export interface GuildList {
  /** 参加を確認できたサーバー */
  ids: string[];
  /** 最後のページまで正しく読み取れなかった原因。null なら、参加しているサーバーのすべて */
  problem: string | null;
  /** 正しく読み取れたページの数。空のページも含む */
  pages: number;
}

/**
 * 参加しているサーバーの一覧を読み取る。途中で失敗しても、それまでに参加を確認できたものは返す。
 * 途中で切れたページを最後と間違えないよう、件数が少なくても、空のページが返るまで続ける。
 * 1件もないときは、一時的な異常と区別するため、もう一度読み取って同じ結果になることを確かめる。
 * ページ内の並び順は Discord が保証していないため、並べ替えてから最大の ID を次の起点にする。
 */
export async function listGuilds(ctx: HttpContext): Promise<GuildList> {
  const ids: string[] = [];
  let pages = 0;
  let emptyPages = 0;
  try {
    for (;;) {
      const page = await read(ctx, `/users/@me/guilds?limit=${GUILD_PAGE_SIZE}&after=${ids.at(-1) ?? "0"}`);
      if (!Array.isArray(page) || page.length > GUILD_PAGE_SIZE) throw new Error("Discord returned an invalid server list");
      if (page.length === 0) {
        pages++;
        if (ids.length > 0 || ++emptyPages === 2) return { ids, problem: null, pages };
        continue;
      }
      if (emptyPages > 0) throw new Error("Discord returned inconsistent server lists");
      const pageIds = (page as ({ id?: unknown } | null)[]).map((guild) => {
        if (!isId(guild?.id)) throw new Error("Discord returned an invalid server list");
        return BigInt(guild.id);
      });
      pageIds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      // 重複や、起点以前への巻き戻りがあれば、残りを正しく読み取れているとは言えない
      let last = BigInt(ids.at(-1) ?? 0);
      for (const id of pageIds) {
        if (id <= last) throw new Error("Discord returned an invalid server list");
        last = id;
      }
      ids.push(...pageIds.map(String));
      pages++;
    }
  } catch (error) {
    return { ids, problem: String(error), pages };
  }
}

/**
 * `absent` は、Discord が「Unknown Guild」と答えたこと。
 * `inaccessible` は「Missing Access」と答えたこと。退出した後にも返るが、参加中の一時的な異常とも区別できないため、これだけでは退出とみなさない。
 * `halt` は、ほかのサーバーでも同じ結果になる見込みで、続けて確かめないほうがよいこと。
 */
export type Membership =
  | { status: "present" | "absent" }
  | { status: "inaccessible"; cause: string }
  | { status: "unknown"; cause: string; halt: boolean };

/** 1つのサーバーを照会する。 */
export async function probeGuild(ctx: HttpContext, guildId: string): Promise<Membership> {
  try {
    const response = await get(ctx, `/guilds/${guildId}`);
    const { status } = response;
    const body = (await response.clone().json().catch(() => null)) as { id?: unknown; code?: unknown } | null;
    if (response.ok && body?.id === guildId) return { status: "present" };
    // 経路の誤りや中継の障害でも起きる一般的な 404 と区別する
    if (status === 404 && body?.code === UNKNOWN_GUILD) return { status: "absent" };
    // 権限不足（50013）や、中継の障害などによる一般的な 403 と区別する
    if (status === 403 && body?.code === MISSING_ACCESS) return { status: "inaccessible", cause: await describeResponse(response) };
    return { status: "unknown", cause: await describeResponse(response), halt: status === 401 || status === 429 || status >= 500 };
  } catch (error) {
    return { status: "unknown", cause: String(error), halt: true };
  }
}
