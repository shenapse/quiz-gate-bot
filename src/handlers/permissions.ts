import { PermissionFlagsBits, type APIRole } from "discord-api-types/v10";
import { fetchRole } from "../discord/rest";
import { SENSITIVE_PERMISSIONS } from "../discord/role-permissions";
import { truncate } from "../discord/messages";
import { UserFacingError } from "../errors";
import { matchesCategory } from "../quiz/category";
import { listGates } from "../services/gates";
import type { HandlerContext } from "./context";

export const has = (permissions: bigint, bit: bigint) =>
  (permissions & PermissionFlagsBits.Administrator) !== 0n || (permissions & bit) === bit;

export interface Admin {
  guildId: string;
  userId: string;
  permissions: bigint;
}

export const canGrant = (role: Pick<APIRole, "permissions">, admin: Admin): boolean =>
  has(admin.permissions, BigInt(role.permissions) & SENSITIVE_PERMISSIONS);

/**
 * サーバー専用パックの変更は、そこから出題するゲートの難易度を変える。
 * `categories`（変更前後の出題対象）を使うゲートのロールがすべて操作者の権限内か確認する。
 */
export async function assertCanChangeQuestions(
  ctx: HandlerContext,
  admin: Admin,
  categories: readonly string[],
): Promise<void> {
  if (has(admin.permissions, PermissionFlagsBits.Administrator)) return;
  const affected = (await listGates(ctx.db, admin.guildId)).filter((gate) =>
    gate.rules.some((rule) => rule.source === "guild" && categories.some((c) => matchesCategory(c, rule.category))),
  );
  const byRole = new Map(affected.map((gate) => [gate.roleId, gate]));
  await Promise.all(
    [...byRole].map(async ([roleId, gate]) => {
      const role = await fetchRole(ctx, admin.guildId, roleId);
      if (role && !canGrant(role, admin)) {
        throw new UserFacingError(
          `The gate "${truncate(gate.title, 100)}" uses these questions, and its role has admin permissions that you do not have, so you cannot change them.`,
        );
      }
    }),
  );
}
