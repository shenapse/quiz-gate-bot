# Quiz Gate Bot

クイズに合格したメンバーへロールを付与する Discord Bot です。Cloudflare Workers と D1 だけで動き、常時接続のサーバーは不要です。

- パネルのボタンから、本人にだけ見えるメッセージでクイズに回答
- ゲート・受験記録・独自クイズはサーバーごとに独立（組み込みクイズのみ全サーバー共通）
- クイズは YAML / JSON で記述し、カテゴリと問題数を選んで組み合わせ

## セットアップ

Node.js 22 以上、pnpm、Cloudflare アカウントが必要です。

### 1. Discord アプリを用意

[Developer Portal](https://discord.com/developers/applications) でアプリを作成し、Application ID・Public Key・Bot Token を控えます。次の URL でサーバーに追加します（「ロールの管理」権限付き）。

```
https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot+applications.commands&permissions=268435456
```

サーバー設定で、**Bot のロールを付与対象のロールより上に**置いてください。

### 2. D1 を作成してデプロイ

```sh
pnpm install
pnpm wrangler login
pnpm wrangler d1 create quiz-gate-bot   # 出力された database_id を wrangler.toml に記入
pnpm db:migrate:remote
pnpm quiz:sync --remote                 # 組み込みクイズを登録

pnpm run deploy
pnpm wrangler secret put DISCORD_PUBLIC_KEY
pnpm wrangler secret put DISCORD_BOT_TOKEN
```

Developer Portal の **Interactions Endpoint URL** に `https://<Worker のドメイン>/interactions` を設定します。

### 3. コマンドを登録

```sh
cp .dev.vars.example .dev.vars   # 値を記入
pnpm commands:register
```

`DISCORD_GUILD_ID` を設定すると、そのサーバーだけに登録します。グローバル登録と併用するとコマンドが二重に表示されます。

## 使い方

`/quiz-admin` には「サーバー管理」権限が必要です。

| サブコマンド | 内容 |
| --- | --- |
| `import` | `file` か `url` からサーバー専用パックを登録・更新（512KB まで） |
| `packs` / `categories` | 利用できるパック・カテゴリと問題数、難易度の一覧 |
| `gate-create` | ゲートを作成・更新 |
| `gate-list` / `gate-delete` | ゲートの一覧・削除 |
| `panel-post` | 開始パネルを現在のチャンネルに投稿 |
| `preview-gate` / `preview-category` | 試し解き。ロールや待機時間に影響せず、最後に正解と解説を表示 |

```
/quiz-admin import file:quiz.yaml
/quiz-admin preview-category source:guild category:math/algebra
/quiz-admin gate-create slug:member title:入会クイズ role:@Member rules:builtin:physics=5, guild:math/algebra=5
/quiz-admin panel-post slug:member
```

- `rules` は `提供元:カテゴリ=問題数` をカンマ区切りで指定します。親カテゴリを指定すると配下も対象になり、ルールが重なっても同じ問題は出ません。1回の受験は合計50問までです。
- 既定では全問正解で合格、不合格後は600秒待機、解説は非表示です。`pass_threshold:80` のように指定すると正答率で判定します。
- 既存の `slug` を指定すると更新になり、省略した任意項目は現在の値のままです。
- 受験を中断しても、パネルを押せば続きから再開します。ゲートを更新した場合や24時間を過ぎた場合は最初からになります。
- 自分が持っていない管理権限（管理者、ロールの管理など）を含むロールは指定できません。

## クイズの書き方

```yaml
slug: my-quiz            # 同じ slug で再登録すると更新
name: 数学クイズ
description: 任意
difficulty: beginner     # 任意。自由な短いラベル
questions:
  - key: q1              # パック内で一意
    category: math/algebra/linear
    type: single         # single: 正解1つ / multiple: 完全一致で正解
    prompt: "2x = 8 の解は？"
    choices:             # 2〜25件
      - { id: a, label: "3" }
      - { id: b, label: "4" }
    answers: [b]
    explanation: 任意の解説
    difficulty: beginner # 任意。省略時はパックの値を表示
    enabled: true        # 任意。false で出題対象から除外
```

JSON でも同じ構造で書けます。再登録すると、ファイルからなくなった問題は削除されます。

カテゴリは小文字に変換され、空白は `-` になります。`,` `=` `:` は使えません。文字数の上限は、選択肢100、問題文1500、解説1000です。

### 組み込みクイズの同期

`quizzes/builtin/` の `.yaml` / `.yml` / `.json` を D1 に反映します。

```sh
pnpm quiz:sync --dry-run   # 検証して SQL を表示
pnpm quiz:sync --local     # ローカル（既定）
pnpm quiz:sync --remote    # 本番
pnpm quiz:sync --remote --prune                         # ファイルのない組み込みパックを削除
pnpm quiz:sync --remote --dir ./my-quizzes --guild <サーバーID>  # サーバー専用として登録
```

GitHub Actions（`deploy.yml`）は、`main` への push 時に型チェックとテストを実行し、マイグレーション、Worker のデプロイ、組み込みクイズの同期を行います。リポジトリの Secrets に `CLOUDFLARE_API_TOKEN`（Workers Scripts と D1 の編集権限）と `CLOUDFLARE_ACCOUNT_ID` を設定してください。

## 開発

```sh
pnpm db:migrate:local && pnpm quiz:sync --local
pnpm dev
pnpm typecheck && pnpm test
```

スキーマを変更したら `pnpm db:generate` でマイグレーションを生成します。
