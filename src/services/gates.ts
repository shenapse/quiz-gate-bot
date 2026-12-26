import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { gates, type Gate } from "../db/schema";

export async function findGateBySlug(db: Db, guildId: string, slug: string): Promise<Gate | undefined> {
  return db.query.gates.findFirst({ where: and(eq(gates.guildId, guildId), eq(gates.slug, slug)) });
}

export async function findGateById(db: Db, guildId: string, id: string): Promise<Gate | undefined> {
  return db.query.gates.findFirst({ where: and(eq(gates.guildId, guildId), eq(gates.id, id)) });
}

export async function listGates(db: Db, guildId: string): Promise<Gate[]> {
  return db.query.gates.findMany({ where: eq(gates.guildId, guildId), orderBy: gates.slug });
}

export type GateSettings = Pick<Gate, "guildId" | "slug" | "title" | "roleId" | "rules"> &
  Partial<
    Pick<
      Gate,
      | "description"
      | "passType"
      | "passThreshold"
      | "cooldownSeconds"
      | "showExplanations"
      | "shuffleQuestions"
      | "shuffleChoices"
    >
  >;

/** 省略した任意項目は、新規なら既定値、更新なら現在の値のままになる。 */
export async function upsertGate(db: Db, settings: GateSettings, now: Date): Promise<Gate> {
  const [gate] = await db
    .insert(gates)
    .values({ ...settings, id: crypto.randomUUID(), createdAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: [gates.guildId, gates.slug], set: { ...settings, updatedAt: now } })
    .returning();
  return gate!;
}

export async function deleteGate(db: Db, guildId: string, slug: string): Promise<boolean> {
  const deleted = await db
    .delete(gates)
    .where(and(eq(gates.guildId, guildId), eq(gates.slug, slug)))
    .returning({ id: gates.id });
  return deleted.length > 0;
}
