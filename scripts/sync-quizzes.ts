import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildSyncSql, loadPacks } from "./quiz-files";

const USAGE = `使い方: pnpm quiz:sync [--local | --remote | --dry-run] [オプション]

  --local          ローカルの D1 に反映（既定）
  --remote         本番の D1 に反映
  --dry-run        検証して SQL を標準出力に表示するだけ
  --dir <path>     読み込むディレクトリ（既定: quizzes/builtin）
  --guild <id>     組み込みではなく、指定サーバー専用のパックとして登録
  --prune          ファイルが存在しない組み込みパックを D1 から削除
  --database <n>   wrangler.toml の D1 名またはバインディング名（既定: DB）`;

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
  if (values.local && values.remote) throw new Error("--local と --remote は同時に指定できません。");
  if (values.guild !== undefined && !/^\d{17,20}$/.test(values.guild)) throw new Error("--guild が正しいサーバー ID ではありません。");
  if (values.prune && values.guild) throw new Error("--prune は組み込みパックにのみ使えます。");

  const packs = await loadPacks(resolve(values.dir));
  const sql = buildSyncSql(packs, { guildId: values.guild ?? null, prune: values.prune });
  for (const { file, pack } of packs) console.error(`✓ ${file} (${pack.slug}, ${pack.questions.length}問)`);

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
