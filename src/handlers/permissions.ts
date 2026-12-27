import { PermissionFlagsBits, type APIRole } from "discord-api-types/v10";
import type { Gate } from "../db/schema";
import { truncate } from "../discord/messages";
import { fetchRole, fetchRoles } from "../discord/rest";
import { isDangerousRole, SENSITIVE_PERMISSIONS } from "../discord/role-permissions";
import { UserFacingError } from "../errors";
import { usesCategories } from "../quiz/impact";
import type { CategoryRef } from "../quiz/rules";
import { listGates } from "../services/gates";
import type { HandlerContext } from "./context";

/*
 * 管理操作の権限の決まり
 * - すべての操作に「サーバー管理」が必要
 * - ゲートの操作には、付与するロールが含む強い権限を、操作者も持っている必要がある
 * - 合否と管理操作のログの投稿先は、すべてのゲートの内容が見えるようになるため、管理者だけが変えられる
 * - 問題の変更と、正解を見る操作には、その問題を出題するすべてのゲートについて同じ条件が必要
 * - 危険な権限を含むロールは、操作者が管理者でも、付与先に設定することも、配布を始めることもできない
 */

export const has = (permissions: bigint, bit: bigint) =>
  (permissions & PermissionFlagsBits.Administrator) !== 0n || (permissions & bit) === bit;

export interface Admin {
  guildId: string;
  userId: string;
  permissions: bigint;
}

export function assertManager(permissions: bigint): void {
  if (!has(permissions, PermissionFlagsBits.ManageGuild)) {
    throw new UserFacingError("You need the Manage Server permission to do this.");
  }
}

type RolePermissions = Pick<APIRole, "permissions">;

/** 管理者はロールの権限によらず操作できるため、Discord への問い合わせを省ける */
export const isAdministrator = (admin: Admin) => has(admin.permissions, PermissionFlagsBits.Administrator);

export function assertAdministrator(admin: Admin): void {
  if (!isAdministrator(admin)) {
    throw new UserFacingError("You need the Administrator permission to do this, because this log covers every gate in the server.");
  }
}

const hasAuthority = (role: RolePermissions, admin: Admin): boolean =>
  has(admin.permissions, BigInt(role.permissions) & SENSITIVE_PERMISSIONS);

/** このロールを付与するゲートを操作してよいか。危険なロールのゲートも、管理者なら停止・削除・修復できる。 */
export function assertAuthority(role: RolePermissions, admin: Admin): void {
  if (!hasAuthority(role, admin)) {
    throw new UserFacingError("You cannot manage this gate, because its role has admin permissions that you do not have.");
  }
}

/** ゲートの付与先にして、配布してよいロールか */
export function assertCanGrant(role: RolePermissions, admin: Admin): void {
  if (isDangerousRole(role)) {
    throw new UserFacingError(
      "A quiz cannot give out a role with admin or moderation permissions, such as Administrator or Manage Roles. Choose another role under **Title & role**, or remove those permissions from the role.",
    );
  }
  if (!hasAuthority(role, admin)) {
    throw new UserFacingError("You cannot choose a role with admin permissions that you do not have.");
  }
}

/** 既存のゲートを操作してよいか。ロールが削除済みなら、得られる権限がないため制限しない。 */
export async function assertCanManageGate(ctx: HandlerContext, admin: Admin, gate: Gate): Promise<void> {
  if (isAdministrator(admin)) return;
  const role = await fetchRole(ctx, admin.guildId, gate.roleId);
  if (role) assertAuthority(role, admin);
}

/** ゲートの設定（変更後は `nextRoleId` を付与する）を変えてよいか。付与先を変えるときは新旧両方のロールを確認する。 */
export async function assertCanChangeGate(ctx: HandlerContext, admin: Admin, gate: Gate, nextRoleId: string): Promise<void> {
  const [, next] = await Promise.all([
    nextRoleId === gate.roleId ? undefined : assertCanManageGate(ctx, admin, gate),
    fetchRole(ctx, admin.guildId, nextRoleId),
  ]);
  if (!next) return;
  if (nextRoleId === gate.roleId) assertAuthority(next, admin);
  assertCanGrant(next, admin);
}

/**
 * `used` のカテゴリの問題を変更したり、正解を見たりしてよいか。
 * どちらも、その問題を出題するゲートに合格しやすくするため、すべてのゲートのロールを確認する。
 */
export async function assertCanAccessQuestions(
  ctx: HandlerContext,
  admin: Admin,
  used: readonly CategoryRef[],
  gates?: readonly Gate[],
): Promise<void> {
  if (isAdministrator(admin)) return;
  const affected = (gates ?? (await listGates(ctx.db, admin.guildId))).filter((gate) => usesCategories(gate, used));
  if (affected.length === 0) return;
  const roles = new Map((await fetchRoles(ctx, admin.guildId)).map((role) => [role.id, role]));
  const blocked = affected.find((gate) => {
    const role = roles.get(gate.roleId);
    return role && !hasAuthority(role, admin);
  });
  if (blocked) {
    throw new UserFacingError(
      `The gate "${truncate(blocked.title, 100)}" uses these questions, and its role has admin permissions that you do not have, so you cannot change them or see their answers.`,
    );
  }
}
