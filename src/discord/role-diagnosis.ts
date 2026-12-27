import { PermissionFlagsBits, type APIRole } from "discord-api-types/v10";
import { allTargets, failRolesOf, moderationOf, NO_FAIL_ACTION, type FailSetting, type RoleTargets } from "../services/roles";
import type { RoleSetup } from "./rest";
import { isDangerousRole } from "./role-permissions";

export interface RoleIssue {
  code:
    | "role_missing"
    | "role_not_assignable"
    | "role_dangerous"
    | "remove_role_missing"
    | "remove_role_not_removable"
    | "remove_role_dangerous"
    | "fail_role_missing"
    | "fail_role_not_assignable"
    | "fail_role_dangerous"
    | "bot_lacks_manage_roles"
    | "bot_lacks_kick_members"
    | "bot_lacks_ban_members"
    | "bot_role_too_low"
    | "required_role_missing";
  problem: string;
  /** 管理者が行う改善方法 */
  fix: string;
}

/** `a` が `b` より上のロールか。position が同じなら id の小さいほうが上になる。 */
const isAbove = (a: APIRole, b: APIRole) =>
  a.position !== b.position ? a.position > b.position : BigInt(a.id) < BigInt(b.id);

/** `botRoleIds` は、取得できなかったとき null */
export type KnownRoleSetup = Omit<RoleSetup, "botRoleIds"> & { botRoleIds: string[] | null };

const rolesOfBot = ({ guildId, roles }: KnownRoleSetup, botRoleIds: string[]) =>
  roles.filter((role) => role.id === guildId || botRoleIds.includes(role.id));

const botPermissions = (setup: KnownRoleSetup, botRoleIds: string[]): bigint =>
  rolesOfBot(setup, botRoleIds).reduce((all, role) => all | BigInt(role.permissions), 0n);

/** ゲートによらず、Bot がどのロールも付与できない理由。`botRoleIds` が null なら判断しない。 */
export function diagnoseBot(setup: KnownRoleSetup): RoleIssue | null {
  if (!setup.botRoleIds) return null;
  const permissions = botPermissions(setup, setup.botRoleIds);
  if ((permissions & (PermissionFlagsBits.Administrator | PermissionFlagsBits.ManageRoles)) !== 0n) return null;
  return {
    code: "bot_lacks_manage_roles",
    problem: "The bot doesn't have the Manage Roles permission.",
    fix: "In **Server Settings → Roles**, turn on **Manage Roles** for the bot's role.",
  };
}

const MODERATION = {
  kick: { code: "bot_lacks_kick_members", bit: PermissionFlagsBits.KickMembers, name: "Kick Members", verb: "kicked" },
  ban: { code: "bot_lacks_ban_members", bit: PermissionFlagsBits.BanMembers, name: "Ban Members", verb: "banned" },
} as const;

/** Bot が、不合格になった人をキックかBANできない理由。`botRoleIds` が null なら判断しない。 */
function diagnoseModeration(setup: KnownRoleSetup, setting: FailSetting): RoleIssue | null {
  const action = moderationOf(setting);
  if (!action || !setup.botRoleIds) return null;
  const { code, bit, name, verb } = MODERATION[action];
  if ((botPermissions(setup, setup.botRoleIds) & (PermissionFlagsBits.Administrator | bit)) !== 0n) return null;
  return {
    code,
    problem: `The bot doesn't have the ${name} permission, so members who don't pass can't be ${verb}.`,
    fix: `In **Server Settings → Roles**, turn on **${name}** for the bot's role, or have an administrator choose another action under **Quiz settings** → **On failure**.`,
  };
}

const mentions = (ids: string[]) => ids.map((id) => `<@&${id}>`).join(", ");

/**
 * Bot が合格者のロールの変更か不合格時の動作（`failure`）をできない理由と、`requiredRoleId` の条件を誰も満たせない理由をすべて挙げる。問題がなければ空。
 * 同じ種類の問題は、対象のロールをまとめて1つにする。`botRoleIds` が null なら、Bot の権限と順序の問題は挙げない。
 */
export function diagnoseRoles(
  setup: KnownRoleSetup,
  targets: RoleTargets,
  requiredRoleId: string | null = null,
  failure: FailSetting = NO_FAIL_ACTION,
): RoleIssue[] {
  const { guildId, roles, botRoleIds } = setup;
  const issues: RoleIssue[] = [];
  const add = (ids: string[], code: RoleIssue["code"], problem: string, fix: string) => {
    if (ids.length > 0) issues.push({ code, problem, fix });
  };
  const find = (id: string) => roles.find((role) => role.id === id);
  const isMissing = (id: string) => !find(id);
  const isFixed = (id: string) => id === guildId || Boolean(find(id)?.managed);
  const isUsable = (id: string) => !isMissing(id) && !isFixed(id);
  const isDangerous = (id: string) => isUsable(id) && isDangerousRole(find(id)!);
  const have = (ids: string[]) => (ids.length === 1 ? "has" : "have");
  const other = "Choose another role under **Title & roles**.";

  const { grant, remove } = targets;
  const missing = grant.filter(isMissing);
  add(
    missing,
    "role_missing",
    grant.length === 1 ? "The role to give out no longer exists." : `Some roles to give out no longer exist: ${missing.map((id) => `\`${id}\``).join(", ")}.`,
    other,
  );
  add(grant.filter(isFixed), "role_not_assignable", "@everyone and roles managed by an integration can't be given out.", other);
  const dangerous = grant.filter(isDangerous);
  add(
    dangerous,
    "role_dangerous",
    `${mentions(dangerous)} ${have(dangerous)} admin or moderation permissions, so the bot won't give ${dangerous.length === 1 ? "it" : "them"} out.`,
    "Remove those permissions from the role, or choose another role under **Title & roles**.",
  );

  const missingOld = remove.filter(isMissing);
  add(
    missingOld,
    "remove_role_missing",
    `Some roles to remove after passing no longer exist: ${missingOld.map((id) => `\`${id}\``).join(", ")}.`,
    "An administrator can clear them under **Title & roles**.",
  );
  add(
    remove.filter(isFixed),
    "remove_role_not_removable",
    "@everyone and roles managed by an integration can't be removed after passing.",
    "An administrator can clear them under **Title & roles**.",
  );
  const dangerousOld = remove.filter(isDangerous);
  add(
    dangerousOld,
    "remove_role_dangerous",
    `${mentions(dangerousOld)} ${have(dangerousOld)} admin or moderation permissions, so the bot won't remove ${dangerousOld.length === 1 ? "it" : "them"}.`,
    "Remove those permissions from the role, or have an administrator choose another role to remove under **Title & roles**.",
  );

  const onFailure = failRolesOf(failure);
  const otherOnFailure = "Choose another role, or clear it, under **Quiz settings** → **On failure**.";
  const missingFail = onFailure.filter(isMissing);
  add(
    missingFail,
    "fail_role_missing",
    `Some roles to give to members who don't pass no longer exist: ${missingFail.map((id) => `\`${id}\``).join(", ")}.`,
    otherOnFailure,
  );
  add(
    onFailure.filter(isFixed),
    "fail_role_not_assignable",
    "@everyone and roles managed by an integration can't be given to members who don't pass.",
    otherOnFailure,
  );
  const dangerousFail = onFailure.filter(isDangerous);
  add(
    dangerousFail,
    "fail_role_dangerous",
    `${mentions(dangerousFail)} ${have(dangerousFail)} admin or moderation permissions, so the bot won't give ${dangerousFail.length === 1 ? "it" : "them"} to members who don't pass.`,
    "Remove those permissions from the role, or choose another role under **Quiz settings** → **On failure**.",
  );

  if (botRoleIds) {
    const own = rolesOfBot(setup, botRoleIds).filter((role) => role.id !== guildId);
    const tooHigh = [...new Set([...allTargets(targets), ...onFailure])].filter((id) => isUsable(id) && !own.some((role) => isAbove(role, find(id)!)));
    add(
      tooHigh,
      "bot_role_too_low",
      `The bot's highest role is not above ${mentions(tooHigh)}.`,
      `In **Server Settings → Roles**, drag the bot's role above ${mentions(tooHigh)}.`,
    );
  }

  const botIssue = diagnoseBot(setup);
  if (botIssue) issues.push(botIssue);
  const moderationIssue = diagnoseModeration(setup, failure);
  if (moderationIssue) issues.push(moderationIssue);
  if (requiredRoleId && !roles.some((role) => role.id === requiredRoleId)) {
    issues.push({
      code: "required_role_missing",
      problem: "The role members need to take the quiz no longer exists, so nobody can take it.",
      fix: "Choose another required role, or clear it, under **Quiz settings**.",
    });
  }
  return issues;
}

export const formatRoleIssues = (issues: RoleIssue[]): string =>
  issues.map(({ problem, fix }) => `• ${problem}\n  → ${fix}`).join("\n");
