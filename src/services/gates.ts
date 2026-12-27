import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { gates, type Gate } from "../db/schema";
import type { GateRule } from "../quiz/rules";

const ownGate = (guildId: string, id: string) => and(eq(gates.guildId, guildId), eq(gates.id, id));

export async function findGateById(db: Db, guildId: string, id: string): Promise<Gate | undefined> {
  return db.query.gates.findFirst({ where: ownGate(guildId, id) });
}

export async function listGates(db: Db, guildId: string): Promise<Gate[]> {
  return db.query.gates.findMany({ where: eq(gates.guildId, guildId), orderBy: [gates.createdAt, gates.id] });
}

export type GateProfile = Pick<Gate, "title" | "description" | "roleId">;
export type GateChanges = Partial<
  GateProfile &
    Pick<Gate, "passType" | "passThreshold" | "cooldownSeconds" | "showExplanations" | "shuffleQuestions" | "shuffleChoices"> & {
      rules: GateRule[];
    }
>;

/** 出題内容が空の下書きとして作成する。 */
export async function createGate(db: Db, guildId: string, profile: GateProfile, now: Date): Promise<Gate> {
  const id = crypto.randomUUID();
  const [gate] = await db
    .insert(gates)
    .values({ ...profile, id, slug: id, guildId, rules: [], createdAt: now, updatedAt: now })
    .returning();
  return gate!;
}

/** `gate` を読み込んだ後に別の変更が保存されていれば、上書きせず undefined を返す。 */
export async function updateGate(
  db: Db,
  gate: Pick<Gate, "guildId" | "id" | "revision">,
  changes: GateChanges,
  now: Date,
): Promise<Gate | undefined> {
  const [updated] = await db
    .update(gates)
    .set({ ...changes, revision: sql`${gates.revision} + 1`, updatedAt: now })
    .where(and(ownGate(gate.guildId, gate.id), eq(gates.revision, gate.revision)))
    .returning();
  return updated;
}

export async function deleteGate(db: Db, guildId: string, id: string): Promise<Gate | undefined> {
  const [gate] = await db.delete(gates).where(ownGate(guildId, id)).returning();
  return gate;
}
