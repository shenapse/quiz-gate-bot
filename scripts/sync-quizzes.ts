import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildSyncSql, loadPacks } from "./quiz-files";

const USAGE = `Usage: pnpm quiz:sync [--local | --remote | --dry-run] [options]

  --local          Apply to the local D1 (default)
  --remote         Apply to the production D1
  --dry-run        Only validate and print the SQL to stdout
  --dir <path>     Directory to read (default: quizzes/builtin)
  --guild <id>     Register as packs for that server only, not as built-ins
  --prune          Delete built-in packs from D1 that have no file
  --database <n>   D1 name or binding in wrangler.toml (default: DB)`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    // `pnpm quiz:sync -- --remote` の `--` を許容する
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      local: { type: "boolean" },
      remote: { type: "boolean" },
      "dry-run": { type: "boolean" },
      dir: { type: "string", default: "quizzes/builtin" },
      guild: { type: "string" },
      prune: { type: "boolean" },
      database: { type: "string", default: "DB" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (values.local && values.remote) throw new Error("--local and --remote cannot be used together.");
  if (values.guild !== undefined && !/^\d{17,20}$/.test(values.guild)) throw new Error("--guild is not a valid server ID.");
  if (values.prune && values.guild) throw new Error("--prune can only be used with built-in packs.");

  const packs = await loadPacks(resolve(values.dir));
  const sql = buildSyncSql(packs, { guildId: values.guild ?? null, prune: values.prune });
  for (const { file, pack } of packs) console.error(`✓ ${file} (${pack.slug}, ${pack.questions.length} questions)`);

  if (values["dry-run"]) {
    process.stdout.write(sql);
    return 0;
  }

  const workDir = await mkdtemp(join(tmpdir(), "quiz-sync-"));
  try {
    const file = join(workDir, "sync.sql");
    await writeFile(file, sql);
    const target = values.remote ? "--remote" : "--local";
    const result = spawnSync("pnpm", ["exec", "wrangler", "d1", "execute", values.database, target, "--file", file, "--yes"], {
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    return result.status ?? 1;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
