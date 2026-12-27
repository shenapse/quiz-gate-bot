import type { Db } from "../db/client";
import type { GuildDeparture } from "../db/schema";
import { listGuilds, probeGuild, verifyApplication } from "../discord/membership";
import { isId } from "../discord/presence";
import { limitRequests, type HttpContext } from "../discord/rest";
import { describeCause } from "../report";
import { cancelDepartures, claimDepartures, purgeGuild, releaseDepartures, scheduleDepartures } from "../services/departures";

/** wrangler.toml の crons のうち、退出したサーバーの確認のもの。ほかの定期実行と上限を分け合わないよう、別の時刻に実行する */
export const GUILD_CHECK_CRON = "37 */6 * * *";

/*
 * 1回の実行の上限。再試行を含む通信（最大38回）とデータベースの呼び出し（最大11回）の合計も、
 * データベースのクエリ数（最大33）も、Workers の無料プランの上限（50）に収める。
 */
export const MAX_REQUESTS = 38;
/**
 * アプリの確認と、サーバーの一覧の読み取り。1ページ200件のため、約3,200サーバーまで。
 * この件数でも、個別の照会3回と、一覧の再取得（最大17ページ）が MAX_REQUESTS に収まる。
 */
export const MAX_LIST_REQUESTS = 18;
const MAX_LOOKUP_REQUESTS = 14;
export const MAX_LOOKUPS = 10;
export const MAX_PURGES = 3;
/** 先に削除する受験の数。D1 の1日の書き込み行数の上限を、この整理で使い切らないようにする */
export const MAX_PURGED_SESSIONS = 1000;
/** 削除の直前の照会が有効な時間。処理が長く止まった後に、古い結果で削除しない */
const LOOKUP_VALID_MS = 60_000;

type CheckContext = HttpContext & { db: Db };

/** 個別に照会したサーバー */
interface Confirmed {
  departure: GuildDeparture;
  /** 照会を始めた時刻 */
  confirmedAt: number;
}

async function lookUp(base: CheckContext, claimed: GuildDeparture[], maxRequests: number) {
  const { ctx, remaining } = limitRequests(base, maxRequests);
  const found = { present: [] as string[], absent: [] as Confirmed[], inaccessible: [] as Confirmed[], skipped: [] as string[], unknown: 0, causes: new Set<string>() };
  let halted = false;
  for (const departure of claimed) {
    const { guildId } = departure;
    if (halted || remaining() === 0) {
      found.skipped.push(guildId);
      continue;
    }
    if (!isId(guildId)) {
      found.unknown++;
      continue;
    }
    const confirmedAt = ctx.now().getTime();
    const result = await probeGuild(ctx, guildId);
    if (result.status === "present") {
      found.present.push(guildId);
    } else if (result.status === "unknown") {
      found.unknown++;
      found.causes.add(result.cause.slice(0, 200));
      halted = result.halt;
    } else {
      if (result.status === "inaccessible") found.causes.add(result.cause.slice(0, 200));
      found[result.status].push({ departure, confirmedAt });
    }
  }
  return found;
}

async function purge(ctx: CheckContext, confirmed: Confirmed[]) {
  const counts = { purged: 0, purgedSessions: 0 };
  for (const { departure, confirmedAt } of confirmed.slice(0, MAX_PURGES)) {
    const now = ctx.now();
    const quota = MAX_PURGED_SESSIONS - counts.purgedSessions;
    if (quota <= 0 || now.getTime() - confirmedAt > LOOKUP_VALID_MS) break;
    const { sessions, done } = await purgeGuild(ctx.db, departure, now, quota);
    counts.purgedSessions += sessions;
    if (done) counts.purged++;
  }
  return counts;
}

/**
 * 一覧をもう一度最初から読み取り、最初の一覧と比べる。
 * `same` は、最後まで読み取れて、参加しているサーバーがまったく同じだったこと。`conflict` は、2つの一覧が食い違ったこと。
 * `added` は、最初の一覧になかったサーバー。途中までしか読めなくても、参加していることは確か。
 */
async function relist(ctx: CheckContext, first: readonly string[]) {
  const { ids, problem } = await listGuilds(ctx);
  const known = new Set(first);
  const added = ids.filter((id) => !known.has(id));
  const conflict = added.length > 0 || (!problem && ids.length !== first.length);
  return { added, conflict, same: !problem && !conflict, problem };
}

async function check(base: CheckContext) {
  const { ctx, remaining } = limitRequests(base, MAX_REQUESTS);
  const { ctx: listing } = limitRequests(ctx, MAX_LIST_REQUESTS);
  await verifyApplication(listing);
  const { ids, problem, pages } = await listGuilds(listing);
  // 一覧が途中までしか読めなくても、参加していることは確かなため、予約は取り消す
  let canceled = await cancelDepartures(ctx.db, ids);
  if (problem) throw new Error(`The server list is incomplete: ${problem}`);

  const claimedAt = ctx.now();
  const claimed = await claimDepartures(ctx.db, ids, claimedAt, MAX_LOOKUPS);
  // 一覧の再取得に必要な回数を残しておく
  const found = await lookUp(ctx, claimed, Math.min(MAX_LOOKUP_REQUESTS, remaining() - pages));
  if (found.skipped.length > 0) await releaseDepartures(ctx.db, found.skipped, claimedAt);
  // 応答の本文だけで、サーバーの ID は含まない
  if (found.causes.size > 0) console.warn("Guild lookups were inconclusive", [...found.causes]);

  let { unknown } = found;
  /** 一覧から抜けていたが、参加していると分かったサーバー */
  let unlisted = found.present;
  let conflict = unlisted.length > 0;
  const departed = [...found.absent];
  if (conflict) {
    unknown += found.inaccessible.length;
  } else if (found.inaccessible.length > 0) {
    // 「Missing Access」だけでは退出と言えないため、一覧にないことを、照会の後にもう一度確かめる
    const second = await relist(ctx, ids);
    ({ added: unlisted, conflict } = second);
    if (second.same) {
      departed.push(...found.inaccessible);
    } else {
      unknown += found.inaccessible.length;
      console.warn("The second server list did not confirm the first", second.conflict ? "The lists differ" : second.problem);
    }
  }
  const counts = { guilds: ids.length, unlisted: unlisted.length, unknown, skipped: found.skipped.length };
  if (conflict) {
    // 参加しているサーバーが一覧から抜けていたか、一覧が食い違ったなら、ほかのサーバーについても一覧を信用しない
    if (unlisted.length > 0) canceled += await cancelDepartures(ctx.db, unlisted);
    return { ...counts, canceled, scheduled: 0, purged: 0, purgedSessions: 0 };
  }
  const first = departed.filter(({ departure }) => !departure.departedAt).map(({ departure }) => departure.guildId);
  const scheduled = first.length > 0 ? await scheduleDepartures(ctx.db, first, claimedAt, ctx.now()) : 0;
  return { ...counts, canceled, scheduled, ...(await purge(ctx, departed.filter(({ departure }) => departure.departedAt))) };
}

/**
 * Bot が退出したサーバーを確かめ、データの削除の予約、取り消し、削除を進める。
 * データベースの状態だけから続きを判断するため、途中で止まっても、重ねて実行しても問題ない。
 */
export async function runGuildChecks(ctx: CheckContext): Promise<void> {
  try {
    // サーバーを特定できる情報は残さない
    console.log(JSON.stringify({ message: "Guild check", ...(await check(ctx)) }));
  } catch (error) {
    const cause = describeCause(error);
    console.error("Guild check failed", cause);
    // Cloudflare の実行履歴にも失敗として残す
    throw new Error(`Guild check failed: ${cause}`);
  }
}
