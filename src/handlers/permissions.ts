import { PermissionFlagsBits, type APIRole } from "discord-api-types/v10";
import type { Gate } from "../db/schema";
import { truncate } from "../discord/messages";
import { fetchRoles, fetchRolesById } from "../discord/rest";
import { isDangerousRole, SENSITIVE_PERMISSIONS } from "../discord/role-permissions";
import { UserFacingError } from "../errors";
import { usesCategories } from "../quiz/impact";
import type { CategoryRef } from "../quiz/rules";
import { listGates } from "../services/gates";
import { failRolesOf, gateRoles, moderationOf, sameIds, targetsOf } from "../services/roles";
import type { HandlerContext } from "./context";

/*
 * 管理操作の権限の決まり
 * - すべての操作に「サーバー管理」が必要
 * - ゲートの操作には、付与するロールと外すロール、不合格時に付与するロールのすべてについて、それが含む強い権限を、操作者も持っている必要がある
 * - 不合格時にキックかBANをするゲートの操作には、それぞれ「メンバーをキック」「メンバーをBAN」の権限も必要
 * - 合格後に外すロールの指定は、メンバーから広くロールを外せるため、管理者だけが変えられる
 * - 不合格時のキックとBANは、クイズを通じてメンバーを広く追い出せるため、解除を含めて管理者だけが変えられる
 * - 合否と管理操作のログの投稿先は、すべてのゲートの内容が見えるようになるため、管理者だけが変えられる
 * - 問題の変更と、正解を見る操作には、その問題を出題するすべてのゲートについて同じ条件が必要
 * - 危険な権限を含むロールは、操作者が管理者でも、付与先や外すロールに設定することも、配布を始めることもできない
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

export function assertAdministrator(admin: Admin, reason = "this log covers every gate in the server"): void {
  if (!isAdministrator(admin)) {
    throw new UserFacingError(`You need the Administrator permission to do this, because ${reason}.`);
  }
}

/** 外すロールの指定を変えてよいか。解除を含む、どの変更でも確認する。 */
export const assertCanChooseRemovals = (admin: Admin): void =>
  assertAdministrator(admin, "it changes which roles members lose after passing");

/** 不合格時の動作を変えてよいか。キックかBANへの変更と、そこからの変更は管理者に限る。 */
export function assertCanChooseFailAction(admin: Admin, before: Gate, after: Pick<Gate, "failAction">): void {
  if (before.failAction !== after.failAction && (moderationOf(before) || moderationOf(after))) {
    assertAdministrator(admin, "kicking and banning removes members from the server");
  }
}

const MODERATION = {
  kick: { bit: PermissionFlagsBits.KickMembers, name: "Kick Members", past: "kicks" },
  ban: { bit: PermissionFlagsBits.BanMembers, name: "Ban Members", past: "bans" },
} as const;

/** 不合格時の動作に必要な権限を、操作者も持っているか */
function hasModerationAuthority(gate: Pick<Gate, "failAction">, admin: Admin): boolean {
  const action = moderationOf(gate);
  return !action || has(admin.permissions, MODERATION[action].bit);
}

/** 不合格時の動作から見て、このゲートを操作してよいか */
export function assertModerationAuthority(gate: Pick<Gate, "failAction">, admin: Admin): void {
  if (hasModerationAuthority(gate, admin)) return;
  const { name, past } = MODERATION[moderationOf(gate)!];
  throw new UserFacingError(`You need the ${name} permission to manage this gate, because it ${past} members who don't pass.`);
}

const hasAuthority = (role: RolePermissions, admin: Admin): boolean =>
  has(admin.permissions, BigInt(role.permissions) & SENSITIVE_PERMISSIONS);

/** このロールを付与するか外すゲートを操作してよいか。危険なロールのゲートも、管理者なら停止・削除・修復できる。 */
export function assertAuthority(role: RolePermissions, admin: Admin): void {
  if (!hasAuthority(role, admin)) {
    throw new UserFacingError("You cannot manage this gate, because its role has admin permissions that you do not have.");
  }
}

type TargetRole = Pick<APIRole, "id" | "permissions" | "managed">;

/** ゲートの付与先にして、配布してよいロールか */
export function assertCanGrant(role: TargetRole, admin: Admin): void {
  if (role.id === admin.guildId || role.managed) {
    throw new UserFacingError("You cannot choose @everyone or a role managed by an integration.");
  }
  if (isDangerousRole(role)) {
    throw new UserFacingError(
      "A quiz cannot give out a role with admin or moderation permissions, such as Administrator or Manage Roles. Choose another role under **Title & roles**, or remove those permissions from the role.",
    );
  }
  if (!hasAuthority(role, admin)) {
    throw new UserFacingError("You cannot choose a role with admin permissions that you do not have.");
  }
}

/** 合格後に外すロールにしてよいか */
export function assertCanRemove(role: TargetRole, admin: Admin): void {
  if (isDangerousRole(role)) {
    throw new UserFacingError(
      "A quiz cannot remove a role with admin or moderation permissions. Have an administrator choose another role to remove under **Title & roles**, or remove those permissions from the role.",
    );
  }
  assertCanGrant(role, admin);
}

/** 不合格時に付与するロールにして、配布してよいか */
export function assertCanGrantOnFailure(role: TargetRole, admin: Admin): void {
  if (isDangerousRole(role)) {
    throw new UserFacingError(
      "A quiz cannot give out a role with admin or moderation permissions. Choose another role under **Quiz settings** → **On failure**, or remove those permissions from the role.",
    );
  }
  assertCanGrant(role, admin);
}

/** 既存のゲートを操作してよいか。削除済みのロールは、得られる権限がないため制限しない。 */
export async function assertCanManageGate(ctx: HandlerContext, admin: Admin, gate: Gate): Promise<void> {
  if (isAdministrator(admin)) return;
  assertModerationAuthority(gate, admin);
  const roles = await fetchRolesById(ctx, admin.guildId, gateRoles(gate));
  for (const role of roles.values()) assertAuthority(role, admin);
}

/** ゲートの設定（変更後は `after`）を変えてよいか。ロールを変えるときは、新旧すべてのロールを確認する。 */
export async function assertCanChangeGate(ctx: HandlerContext, admin: Admin, gate: Gate, after = gate): Promise<void> {
  const next = targetsOf(after);
  if (!sameIds(targetsOf(gate).remove, next.remove)) assertCanChooseRemovals(admin);
  assertCanChooseFailAction(admin, gate, after);
  assertModerationAuthority(gate, admin);
  const before = gateRoles(gate);
  const roles = await fetchRolesById(ctx, admin.guildId, [...new Set([...before, ...gateRoles(after)])]);
  for (const id of before) {
    const role = roles.get(id);
    if (role) assertAuthority(role, admin);
  }
  const check = (ids: string[], assert: typeof assertCanGrant) => {
    for (const id of ids) {
      const role = roles.get(id);
      // 削除済みのロールが残っていても、ほかの設定は変えられるようにする
      if (role) assert({ ...role, id }, admin);
      else if (!before.includes(id)) throw new UserFacingError("A role you chose no longer exists, so nothing was saved. Please choose again.");
    }
  };
  check(next.grant, assertCanGrant);
  check(next.remove, assertCanRemove);
  check(failRolesOf(after), assertCanGrantOnFailure);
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
  const unmoderated = affected.find((gate) => !hasModerationAuthority(gate, admin));
  if (unmoderated) {
    const { name, past } = MODERATION[moderationOf(unmoderated)!];
    throw new UserFacingError(
      `The gate "${truncate(unmoderated.title, 100)}" uses these questions and ${past} members who don't pass. You need the ${name} permission to change them or see their answers.`,
    );
  }
  const blocked = affected.find((gate) =>
    gateRoles(gate).some((id) => {
      const role = roles.get(id);
      return role && !hasAuthority(role, admin);
    }),
  );
  if (blocked) {
    throw new UserFacingError(
      `The gate "${truncate(blocked.title, 100)}" uses these questions, and its role has admin permissions that you do not have, so you cannot change them or see their answers.`,
    );
  }
}
