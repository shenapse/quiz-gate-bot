import { PermissionFlagsBits, type APIRole } from "discord-api-types/v10";
import type { RoleSetup } from "./rest";
import { isDangerousRole } from "./role-permissions";

export interface RoleIssue {
  code: "role_missing" | "role_not_assignable" | "role_dangerous" | "bot_lacks_manage_roles" | "bot_role_too_low" | "required_role_missing";
  problem: string;
  /** 管理者が行う改善方法 */
  fix: string;
}

/** `a` が `b` より上のロールか。position が同じなら id の小さいほうが上になる。 */
const isAbove = (a: APIRole, b: APIRole) =>
  a.position !== b.position ? a.position > b.position : BigInt(a.id) < BigInt(b.id);

/** Bot が `roleId` を付与できない理由と、`requiredRoleId` の条件を誰も満たせない理由をすべて挙げる。問題がなければ空。 */
export function diagnoseRole(
  { guildId, roles, botRoleIds }: RoleSetup,
  roleId: string,
  requiredRoleId: string | null = null,
): RoleIssue[] {
  const issues: RoleIssue[] = [];
  const target = roles.find((role) => role.id === roleId);
  const botRoles = roles.filter((role) => role.id === guildId || botRoleIds.includes(role.id));

  if (!target) {
    issues.push({
      code: "role_missing",
      problem: "The role to give out no longer exists.",
      fix: "Choose another role under **Title & role**.",
    });
  } else if (target.id === guildId || target.managed) {
    issues.push({
      code: "role_not_assignable",
      problem: "@everyone and roles managed by an integration can't be given out.",
      fix: "Choose another role under **Title & role**.",
    });
  } else {
    if (isDangerousRole(target)) {
      issues.push({
        code: "role_dangerous",
        problem: `<@&${roleId}> has admin or moderation permissions, so the bot won't give it out.`,
        fix: "Remove those permissions from the role, or choose another role under **Title & role**.",
      });
    }
    if (!botRoles.some((role) => role.id !== guildId && isAbove(role, target))) {
      issues.push({
        code: "bot_role_too_low",
        problem: `The bot's highest role is not above <@&${roleId}>.`,
        fix: `In **Server Settings → Roles**, drag the bot's role above <@&${roleId}>.`,
      });
    }
  }

  const permissions = botRoles.reduce((all, role) => all | BigInt(role.permissions), 0n);
  if ((permissions & (PermissionFlagsBits.Administrator | PermissionFlagsBits.ManageRoles)) === 0n) {
    issues.push({
      code: "bot_lacks_manage_roles",
      problem: "The bot doesn't have the Manage Roles permission.",
      fix: "In **Server Settings → Roles**, turn on **Manage Roles** for the bot's role.",
    });
  }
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
