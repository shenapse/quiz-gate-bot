import {
  OverwriteType,
  PermissionFlagsBits,
  type APIGuildMember,
  type APIMessage,
  type APIOverwrite,
  type APIRole,
  type APIUser,
} from "discord-api-types/v10";
import { describeResponse, get, missingOf, type HttpContext, type Missing } from "./rest";

/*
 * 投稿済みのパネルが Discord に残っているかの確認。
 * ゲートを自動で削除する根拠になるため、削除されたと確かに言えるときだけ「消失」とし、それ以外はすべて「不明」とする。
 * 404 のエラーコードだけでは判断せず、Bot がそのサーバーとチャンネルを読める状態にあることも確かめる。
 */

/** `denied` は Bot の権限不足によるもの、`halt` はほかの投稿でも同じ結果になる見込みで、続けて確かめないほうがよいこと */
export type Unknown = { status: "unknown"; cause: string; denied?: boolean; halt?: boolean };

const unknown = (cause: string, flags: Omit<Unknown, "status" | "cause"> = {}): Unknown => ({ status: "unknown", cause, ...flags });

async function rejected(response: Response): Promise<Unknown> {
  const { status } = response;
  return unknown(await describeResponse(response), { denied: status === 403, halt: status === 401 || status === 429 || status >= 500 });
}

/** 投稿を読み取る。`missing` は Discord がないと答えたことを表し、confirmMissing で確かめるまで消失とはみなさない。 */
export async function probeMessage(
  ctx: HttpContext,
  target: { channelId: string; messageId: string },
): Promise<{ status: "present" } | { status: "missing"; missing: Missing } | Unknown> {
  try {
    const response = await get(ctx, `/channels/${target.channelId}/messages/${target.messageId}`);
    if (response.ok) {
      const message = (await response.json()) as Partial<APIMessage> | null;
      return message?.id === target.messageId ? { status: "present" } : unknown("Discord returned a different message");
    }
    const missing = await missingOf(response.clone());
    return missing ? { status: "missing", missing } : await rejected(response);
  } catch (error) {
    return unknown(String(error), { halt: true });
  }
}

interface GuildView {
  /** サーバーのすべてのチャンネル（スレッドは含まない）と、そこでの Bot の権限 */
  permissions: Map<string, bigint>;
}

interface GuildChannel {
  id: string;
  permission_overwrites?: APIOverwrite[];
}

export const isId = (value: unknown): value is string => typeof value === "string" && /^\d{1,20}$/.test(value);

/** `id` のある項目だけからなる、空でない一覧か。1つでも欠けていれば、一覧のすべてを信用しない */
const isList = (value: unknown): value is { id: string }[] => Array.isArray(value) && value.length > 0 && value.every((item) => isId(item?.id));

/** `guildId` のチャンネルの一覧として正しいか。一覧にないことをチャンネルの削除の根拠にするため、成功の応答でも内容を確かめる */
const isChannelList = (value: unknown, guildId: string): value is GuildChannel[] =>
  isList(value) &&
  value.every((channel) => {
    const { guild_id, permission_overwrites: overwrites } = channel as { guild_id?: unknown; permission_overwrites?: unknown };
    // 読み取れない上書きを無視すると、拒否された権限を見落とす
    return (guild_id === undefined || guild_id === guildId) && (overwrites === undefined || (Array.isArray(overwrites) && overwrites.every((item) => isId(item?.id))));
  });

/** チャンネルでの権限。https://discord.com/developers/docs/topics/permissions#permission-overwrites */
function permissionsIn(channel: GuildChannel, guildId: string, botId: string, botRoles: string[], roles: APIRole[]): bigint {
  const own = [guildId, ...botRoles];
  const base = roles.filter(({ id }) => own.includes(id)).reduce((sum, role) => sum | BigInt(role.permissions), 0n);
  if (base & PermissionFlagsBits.Administrator) return ~0n;
  // 上書きの設定が分からなければ、権限がないものとして扱う
  if (!channel.permission_overwrites) return 0n;
  const overwrites = channel.permission_overwrites;
  return [
    overwrites.filter(({ id }) => id === guildId),
    overwrites.filter(({ id, type }) => type === OverwriteType.Role && botRoles.includes(id)),
    overwrites.filter(({ id, type }) => type === OverwriteType.Member && id === botId),
  ].reduce((permissions, layer) => {
    const deny = layer.reduce((sum, overwrite) => sum | BigInt(overwrite.deny), 0n);
    const allow = layer.reduce((sum, overwrite) => sum | BigInt(overwrite.allow), 0n);
    return (permissions & ~deny) | allow;
  }, base);
}

const READABLE = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory;

/** 1つのサーバーについて、投稿の消失を確かめる。サーバーの状態は最初に必要になったときに1回だけ読み取る。 */
export function createMissingCheck(ctx: HttpContext, guildId: string, deadline?: number) {
  let view: Promise<GuildView | Unknown> | undefined;

  const read = async (): Promise<GuildView | Unknown> => {
    const load = async <T>(path: string): Promise<T> => {
      const response = await get(ctx, path, deadline);
      if (!response.ok) throw await rejected(response);
      return (await response.json()) as T;
    };
    try {
      const [channels, roles, { me, member }] = await Promise.all([
        load<unknown>(`/guilds/${guildId}/channels`),
        load<APIRole[]>(`/guilds/${guildId}/roles`),
        load<APIUser>("/users/@me").then(async (me) => ({ me, member: await load<APIGuildMember>(`/guilds/${guildId}/members/${me.id}`) })),
      ]);
      // 障害で空や不正な内容が返ったときに、チャンネルが削除されたとみなさない
      if (!isChannelList(channels, guildId)) return unknown("Discord returned an invalid channel list");
      if (!isList(roles)) return unknown("Discord returned an invalid role list");
      if (!isId(me?.id) || !Array.isArray(member?.roles) || !member.roles.every(isId)) return unknown("Discord returned an invalid bot member");
      return { permissions: new Map(channels.map((channel) => [channel.id, permissionsIn(channel, guildId, me.id, member.roles, roles)])) };
    } catch (error) {
      return typeof error === "object" && error !== null && "status" in error ? (error as Unknown) : unknown(String(error), { halt: true });
    }
  };

  return async (channelId: string, missing: Missing): Promise<{ status: "missing" } | Unknown> => {
    const guild = await (view ??= read());
    if ("status" in guild) return guild;
    const permissions = guild.permissions.get(channelId);
    if (missing === "channel") {
      return permissions === undefined ? { status: "missing" } : unknown("Discord reported the channel as unknown, but it still exists");
    }
    if (permissions === undefined) return unknown("The channel is not in the server's channel list, so the bot's access to it is unknown");
    return (permissions & READABLE) === READABLE
      ? { status: "missing" }
      : unknown("The bot cannot view the channel or read its message history", { denied: true });
  };
}
