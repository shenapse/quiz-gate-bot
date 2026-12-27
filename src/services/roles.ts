import type { Gate, QuizSession } from "../db/schema";

/** 1つのゲートで合格時に付与できるロールの数 */
export const MAX_GRANT_ROLES = 5;
/** 1つのゲートで合格後に外せるロールの数 */
export const MAX_REMOVE_ROLES = 5;
/** 1つのゲートで不合格時に付与できるロールの数 */
export const MAX_FAIL_ROLES = 5;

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

const sorted = (ids: readonly string[]) => [...ids].sort((a, b) => a.length - b.length || (a < b ? -1 : Number(a > b)));

/** 選んだ順によらず、同じロールの組を同じ値で保存する */
export function toRoleColumns({ grant, remove }: RoleTargets): RoleColumns {
  const [roleId, ...extraRoleIds] = sorted(grant);
  return { roleId: roleId!, extraRoleIds, removeRoleIds: sorted(remove) };
}

export const allTargets = ({ grant, remove }: RoleTargets): string[] => [...grant, ...remove];

/** 不合格時の動作の設定 */
export type FailSetting = Pick<Gate, "failAction" | "failRoleIds">;
export const NO_FAIL_ACTION: FailSetting = { failAction: "none", failRoleIds: [] };

/** 保存するときの形。ロールは role のときだけ残し、付与するロールがなければ何もしない設定にする */
export function toFailColumns(failAction: Gate["failAction"], roleIds: readonly string[] = []): FailSetting {
  if (failAction !== "role") return { failAction, failRoleIds: [] };
  const failRoleIds = sorted([...new Set(roleIds)]);
  return failRoleIds.length > 0 ? { failAction, failRoleIds } : NO_FAIL_ACTION;
}

/** 不合格時に付与するロール */
export const failRolesOf = ({ failAction, failRoleIds }: FailSetting): string[] => (failAction === "role" ? [...new Set(failRoleIds)] : []);

/** 不合格時にサーバーから外す動作。それ以外の設定なら null */
export const moderationOf = ({ failAction }: Pick<Gate, "failAction">): "kick" | "ban" | null =>
  failAction === "kick" || failAction === "ban" ? failAction : null;

/** 合格・不合格のどちらかで、ゲートが変更するすべてのロール。操作の権限の確認に使う */
export const gateRoles = (gate: RoleColumns & FailSetting): string[] => [...new Set([...allTargets(targetsOf(gate)), ...failRolesOf(gate)])];

/** 不合格時の動作を、本番の不合格に対して行った結果 */
export type FailOutcome =
  /** `reason` は、付与できなかったロールがあるときの説明 */
  | { action: "role"; roleIds: string[]; progress: RoleProgress; reason: string | null }
  /** `left` は、先に退出していて、キックする必要がなかったこと */
  | { action: "kick" | "ban"; status: "done" | "left" }
  | { action: "kick" | "ban"; status: "failed"; reason: string };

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
