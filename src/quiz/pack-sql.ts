import type { QuizPackInput } from "./format";

export interface SqlStatement {
  sql: string;
  params: (string | null)[];
}

/** D1 の SQL 文は 100KB まで。CLI ではリテラルとして埋め込む（引用符は2倍になる）ため余裕を持たせる。 */
const MAX_CHUNK_BYTES = 45_000;

const NOW = "unixepoch() * 1000";
const PACK_ID =
  "(SELECT id FROM quiz_packs WHERE COALESCE(guild_id, '__builtin__') = COALESCE(?, '__builtin__') AND slug = ?)";

function chunkJson(items: unknown[]): string[] {
  const encoder = new TextEncoder();
  const chunks: string[][] = [[]];
  let size = 0;
  for (const item of items) {
    const json = JSON.stringify(item);
    const bytes = encoder.encode(json).length + 1;
    if (size > 0 && size + bytes > MAX_CHUNK_BYTES) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)!.push(json);
    size += bytes;
  }
  return chunks.map((chunk) => `[${chunk.join(",")}]`);
}

/**
 * パックを冪等に upsert する SQL。スラッシュコマンドと CLI の両方で使う。
 * 問題は json_each でまとめて投入し、無料プランの 1 リクエスト 50 クエリ制限内に収める。
 */
export function buildPackUpsert(
  pack: QuizPackInput,
  { guildId = null, sourceUrl = null }: { guildId?: string | null; sourceUrl?: string | null } = {},
): SqlStatement[] {
  return [
    {
      sql: `INSERT INTO quiz_packs (id, guild_id, slug, name, description, difficulty, source_url, created_at, updated_at)
VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?, ?, ?, ${NOW}, ${NOW})
ON CONFLICT (COALESCE(guild_id, '__builtin__'), slug) DO UPDATE SET
  name = excluded.name, description = excluded.description, difficulty = excluded.difficulty,
  source_url = excluded.source_url, updated_at = excluded.updated_at`,
      params: [guildId, pack.slug, pack.name, pack.description, pack.difficulty, sourceUrl],
    },
    {
      sql: `DELETE FROM questions WHERE pack_id = ${PACK_ID}
  AND question_key NOT IN (SELECT value FROM json_each(?))`,
      params: [guildId, pack.slug, JSON.stringify(pack.questions.map((q) => q.key))],
    },
    ...chunkJson(pack.questions).map((json) => ({
      sql: `INSERT INTO questions (id, pack_id, question_key, category, type, prompt, choices_json, answers_json, explanation, difficulty, enabled)
SELECT lower(hex(randomblob(16))), ${PACK_ID},
  json_extract(value, '$.key'), json_extract(value, '$.category'), json_extract(value, '$.type'),
  json_extract(value, '$.prompt'), json_extract(value, '$.choices'), json_extract(value, '$.answers'),
  json_extract(value, '$.explanation'), json_extract(value, '$.difficulty'), json_extract(value, '$.enabled')
FROM json_each(?) WHERE true
ON CONFLICT (pack_id, question_key) DO UPDATE SET
  category = excluded.category, type = excluded.type, prompt = excluded.prompt,
  choices_json = excluded.choices_json, answers_json = excluded.answers_json,
  explanation = excluded.explanation, difficulty = excluded.difficulty, enabled = excluded.enabled`,
      params: [guildId, pack.slug, json],
    })),
  ];
}

/** 指定した slug 以外の組み込みパックを削除する SQL（CLI の --prune 用）。 */
export const buildBuiltinPrune = (keepSlugs: string[]): SqlStatement => ({
  sql: "DELETE FROM quiz_packs WHERE guild_id IS NULL AND slug NOT IN (SELECT value FROM json_each(?))",
  params: [JSON.stringify(keepSlugs)],
});

/** プレースホルダーをエスケープ済みリテラルに置き換える（バインドできない wrangler の --file 用）。 */
export function inlineSql({ sql, params }: SqlStatement): string {
  const parts = sql.split("?");
  if (parts.length !== params.length + 1) throw new Error("SQL placeholder count mismatch");
  const literal = (value: string | null) => (value === null ? "NULL" : `'${value.replaceAll("'", "''")}'`);
  return `${parts.map((part, i) => (i < params.length ? part + literal(params[i] ?? null) : part)).join("")};`;
}
