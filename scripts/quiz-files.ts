import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { detectFormat, parseQuizPack, type QuizPackInput } from "../src/quiz/format";
import { buildBuiltinPrune, buildPackUpsert, inlineSql } from "../src/quiz/pack-sql";

export interface LoadedPack {
  file: string;
  pack: QuizPackInput;
}

/** ディレクトリ以下のクイズファイルをすべて検証する。1件でも不正なら全件分のエラーをまとめて投げる。 */
export async function loadPacks(dir: string): Promise<LoadedPack[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();

  const packs: LoadedPack[] = [];
  const errors: string[] = [];
  const fileBySlug = new Map<string, string>();
  for (const path of files) {
    const format = detectFormat(path);
    if (!format) continue;
    const file = relative(dir, path);
    try {
      const pack = parseQuizPack(await readFile(path, "utf8"), format);
      const existing = fileBySlug.get(pack.slug);
      if (existing) throw new Error(`slug "${pack.slug}" is already used by ${existing}`);
      fileBySlug.set(pack.slug, file);
      packs.push({ file, pack });
    } catch (error) {
      errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (errors.length > 0) throw new Error(errors.join("\n\n"));
  if (packs.length === 0) throw new Error(`No quiz files found: ${dir}`);
  return packs;
}

export function buildSyncSql(packs: LoadedPack[], options: { guildId: string | null; prune?: boolean }): string {
  const statements = packs.flatMap(({ pack }) => buildPackUpsert(pack, { guildId: options.guildId }));
  if (options.prune) statements.push(buildBuiltinPrune(packs.map(({ pack }) => pack.slug)));
  return `${statements.map(inlineSql).join("\n\n")}\n`;
}
