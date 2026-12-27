import { PermissionFlagsBits, type APIRole } from "discord-api-types/v10";

const combine = (bits: bigint[]) => bits.reduce((all, bit) => all | bit, 0n);

/** クイズの合格だけで渡すには危険な管理権限。これを含むロールは、操作者が管理者でも配布しない。 */
const DANGEROUS_PERMISSIONS = combine([
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageThreads,
  PermissionFlagsBits.ManageGuildExpressions,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.ViewCreatorMonetizationAnalytics,
]);

/** 「サーバー管理」だけを持つ人が、ゲート経由で自分より強い権限を得るのを防ぐ対象 */
export const SENSITIVE_PERMISSIONS = DANGEROUS_PERMISSIONS | PermissionFlagsBits.MentionEveryone;

export const isDangerousRole = (role: Pick<APIRole, "permissions">): boolean =>
  (BigInt(role.permissions) & DANGEROUS_PERMISSIONS) !== 0n;
