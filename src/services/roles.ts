import type { Gate, QuizSession } from "../db/schema";

/** 1つのゲートで合格時に付与できるロールの数 */
export const MAX_GRANT_ROLES = 5;
/** 1つのゲートで合格後に外せるロールの数 */
export const MAX_REMOVE_ROLES = 5;

/** 合格者のロールの変更。grant をすべて持っていることを確認してから、remove だけを外す */
export interface RoleTargets {
  grant: string[];
  remove: string[];
}

/** 1つの合格での、ロールごとの処理の結果。failed 以外は済んだものとして、同じ合格では繰り返さない */
export type RoleState =
  | "granted"
  /** 付与する前から持っていた */
  | "held"
  | "removed"
  /** 外す前から持っていなかった */
  | "absent"
  | "failed";
export type RoleProgress = Record<string, RoleState>;

/** 保存するときの形。roleId は、付与するロールが1つだけだったときからある列 */
type RoleColumns = Pick<Gate, "roleId" | "extraRoleIds" | "removeRoleIds">;

export const targetsOf = ({ roleId, extraRoleIds, removeRoleIds }: RoleColumns): RoleTargets => {
  const grant = [...new Set([roleId, ...extraRoleIds])];
  return { grant, remove: [...new Set(removeRoleIds)].filter((id) => !grant.includes(id)) };
};

/** 選んだ順によらず、同じロールの組を同じ値で保存する */
export function toRoleColumns({ grant, remove }: RoleTargets): RoleColumns {
  const sorted = (ids: string[]) => [...ids].sort((a, b) => a.length - b.length || (a < b ? -1 : Number(a > b)));
  const [roleId, ...extraRoleIds] = sorted(grant);
  return { roleId: roleId!, extraRoleIds, removeRoleIds: sorted(remove) };
}

export const allTargets = ({ grant, remove }: RoleTargets): string[] => [...grant, ...remove];

export const sameIds = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id) => b.includes(id));

/** 付与するロールが1つで、外すロールがない */
export const isSingleRole = ({ grant, remove }: RoleTargets): boolean => grant.length === 1 && remove.length === 0;

export const isGranted = (state: RoleState | undefined): boolean => state === "granted" || state === "held";
export const isRemoved = (state: RoleState | undefined): boolean => state === "removed" || state === "absent";

export const allGranted = ({ grant }: RoleTargets, progress: RoleProgress): boolean => grant.every((id) => isGranted(progress[id]));

/** 今のロールから見て、この合格で行う変更が残っているか。外し終えたロールは、付け直されていても対象にしない */
export const needsRoleChanges = ({ grant, remove }: RoleTargets, progress: RoleProgress, held: readonly string[]): boolean =>
  grant.some((id) => !held.includes(id)) || remove.some((id) => held.includes(id) && !isRemoved(progress[id]));

/** 合格した後に、ゲートのロールの組が一度も変わっていないか */
export const sameRoleSet = (session: Pick<QuizSession, "roleId" | "rolesRevision">, gate: Pick<Gate, "roleId" | "rolesRevision">): boolean =>
  session.roleId === gate.roleId && session.rolesRevision === gate.rolesRevision;
