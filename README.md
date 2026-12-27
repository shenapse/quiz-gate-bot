# Quiz Gate Bot

クイズに合格したメンバーへロールを付与する Discord Bot です。Cloudflare Workers と D1 だけで動き、常時接続のサーバーは不要です。

- Bot の表示と組み込みクイズは英語
- コマンドは導入時の `/setup` だけ。管理も受験もボタンとドロップダウンで操作
- 受験者はパネルのボタンから、本人にだけ見えるメッセージでクイズに回答
- ゲート・受験記録・独自クイズはサーバーごとに独立（組み込みクイズのみ全サーバー共通）
- クイズは YAML / JSON で記述し、カテゴリと問題数を選んで組み合わせ

## セットアップ

Node.js 22 以上、pnpm、Cloudflare アカウントが必要です。

### 1. Discord アプリを用意

[Developer Portal](https://discord.com/developers/applications) でアプリを作成し、Application ID・Public Key・Bot Token を控えます。次の URL でサーバーに追加します（「ロールの管理」「チャンネルを見る」「メッセージを送信」「埋め込みリンク」権限付き）。

```
https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot+applications.commands&permissions=268454912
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

`/quiz-admin` を使っていた旧バージョンから更新する場合は、デプロイ後にコマンドを再登録し（GitHub Actions でデプロイする場合は自動）、Bot に上記の権限を追加してください。既存のゲートと投稿済みのパネルはそのまま使えます。

受験の途中や合格後にゲートを変更した記録は、更新時のマイグレーション（`0002_session_safety`）で引き継がれません。受験中なら最初からになり、ロールを受け取れていない合格者は再受験が必要です。付与済みのロールには影響しません。

ロールの付与状態を記録するマイグレーション（`0003_role_delivery`）より前の合格も、付与済みか確認できないため引き継がれません。ロールを受け取れていない合格者は再受験が必要です。受験中の記録と付与済みのロールには影響しません。

## 使い方

管理者用のチャンネルで `/setup` を実行すると、管理パネルが投稿されます。以降はパネルのボタンから操作します。操作には「サーバー管理」権限が必要で、操作画面は本人にだけ表示されます。

| ボタン | 内容 |
| --- | --- |
| Manage gates | ゲートを選んで、設定の変更、パネルの投稿、試し解き、削除 |
| Create gate | タイトル・説明・ロールを決めて下書きを作成 |
| Upload quiz pack | YAML / JSON ファイルをアップロードして、サーバー専用パックを登録・更新（512KB まで） |
| Quiz packs | 利用できるパック・カテゴリと問題数、難易度の一覧。サーバー専用パックのダウンロードと削除 |
| Try a category | カテゴリと問題数を選んで試し解き |
| Error log | エラーを記録するチャンネルと、重大なエラーでメンションするロールの設定 |

ゲートを公開する手順:

1. 「Create gate」で下書きを作る
2. 「Questions」でカテゴリと問題数を選ぶ（複数選ぶ場合は繰り返す）
3. 必要に応じて「Quiz settings」を変更し、「Preview」で確認する
4. 「Post start panel」でチャンネルを選ぶ

投稿の直前に、Bot がロールを付与できるかを確認します。次の問題があれば投稿せず、直し方を表示します。

- 付与するロールが削除されている、または配布できない（@everyone、連携サービスが管理するロール、下記の権限を含むロール）
- Bot に「ロールの管理」権限がない
- Bot のロールが、付与するロールより上にない

連打による重複を防ぐため、同じゲートのパネルを同じチャンネルへ投稿し直すには30秒空けてください。

- 親カテゴリを選ぶと配下も対象になり、カテゴリが重なっても同じ問題は出ません。1回の受験は合計50問、20カテゴリまでです。
- 既定では全問正解で合格、不合格後は10分待機、解説は非表示です。
- 試し解きはロールや待機時間に影響せず、最後に正解と解説を表示します。
- ロール取得済のメンバーがパネルを押すと、再受験が不要なことを伝えたうえで、遊び（for fun）として出題します。フッターには「For fun」と表示されます。ロールや待機時間に影響せず、解説の表示はゲートの設定に従います。
- 受験を中断しても、パネルを押せば続きから再開します。ゲートの設定を変更した場合や開始から24時間を過ぎた場合は最初からになり、それまでの画面からの回答は受け付けません（試し解きと for fun も同じ）。
- 合格したのにロールを受け取れなかった場合は、結果の「Get my role」か、パネルの「Start quiz」から、再受験せずに受け取れます。結果のメッセージを閉じても、後からパネルで再試行できます。
- 1回の合格でロールを受け取れるのは1回だけです。受け取った後にロールを外されたメンバーは、再受験して合格する必要があります。
- 合格後にゲートのロールを変えると、それまでの合格ではロールを受け取れません。「Get my role」を押しても変更前・変更後のどちらのロールも付与せず、再受験を案内します。ロール以外の設定の変更では、引き続き受け取れます。付与済みのロールには影響しません。
- パネルには、説明に加えて、付与されるロール・問題数・合格条件・再受験の待機時間が表示されます。これらを変更したときは、パネルを投稿し直すと反映されます。
- 次の権限を含むロールは、操作する人が管理者でも配布できません: 管理者、サーバー管理、ロールの管理、チャンネルの管理、ウェブフックの管理、メッセージの管理、スレッドの管理、絵文字などの管理、メンバーのキック・BAN・タイムアウト、収益化分析の表示。ゲートの作成・変更時に加えて付与の直前にも確認するため、既存のゲートや、後から権限を追加したロールでも付与しません。
- 既存のゲートのロールが上記に当てはまる場合は、「Title & role」で別のロールを選ぶか、ロールから権限を外してください。それまで、ほかの設定は変更できません。
- 「全員にメンション」を含むロールのゲートは、その権限を持つ人だけが作成・変更できます。
- 自分が持っていない上記の権限を含むロールのゲートがある場合、そのゲートが出題するカテゴリの問題は、アップロードや削除で変更できません。
- ダウンロードしたファイルは正解を含みます。同じ slug で再アップロードできますが、コメントと元の書式は残りません。

### エラーログ

「Error log」でログチャンネルを選ぶと、Bot のエラーがそのチャンネルに投稿されます。選んだときに確認のメッセージを投稿します。選択を外すと投稿をやめます。

次のようにスタッフの対応が必要なエラーでは、「Alert role」で選んだロールにメンションして対応を依頼します。同じ問題でのメンションは1時間に1回までで、その間もログは残ります。

- 合格者にロールを付与できない（Bot の権限不足、ロールの順序、ロールの削除、配布できない権限を含むロール）
- 問題が未設定または不足していて、クイズを開始できない

通信の失敗、Bot 内部のエラー、事前の確認によるパネル投稿の中止は、メンションなしで記録します。

Discord の混雑（HTTP 429）や一時的な障害には、短い時間の範囲で最大3回まで試行します。それでも失敗したときに、操作した人への案内とログを残します。

- メンションするロールは「このロールに対して @mention を許可する」を有効にするか、Bot にログチャンネルでの「全員にメンション」権限を付けてください。
- エラーの内容と操作した人が表示されるため、スタッフ専用のチャンネルをおすすめします。
- D1 の障害や Bot Token の誤りなどでチャンネルに投稿できないエラーは、Cloudflare の Workers Logs だけに残ります。
- 旧バージョンで投稿した管理パネルにはこのボタンがないため、`/setup` で投稿し直してください。

## クイズの書き方

```yaml
slug: my-quiz            # 同じ slug で再登録すると更新
name: 数学クイズ
description: 任意
difficulty: Year 7       # 任意。自由な短いラベル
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
    difficulty: Year 9   # 任意。省略時はパックの値を表示
    enabled: true        # 任意。false で出題対象から除外
```

JSON でも同じ構造で書けます。再登録すると、ファイルからなくなった問題は削除されます。

組み込みクイズの `difficulty` は、数学と物理ではイングランドの教育課程を目安にした学年（`Year 7–8` など）、Discord では想定する利用者（`Level 1: Newcomer`、`Level 2: Regular`、`Level 3: Moderator`）、常識（Common Sense）では必要な判断の複雑さ（`Level 1: Everyday`、`Level 2: Independent`、`Level 3: Critical`）です。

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

GitHub Actions（`deploy.yml`）は、PR と `main`・`production` への push 時に型チェックとテストを実行します。デプロイするのは `production` への push 時だけで、マイグレーション、Worker のデプロイ、組み込みクイズの同期（ファイルのないパックは削除）、コマンドのグローバル登録を行います。リポジトリの Secrets に `CLOUDFLARE_API_TOKEN`（Workers Scripts と D1 の編集権限）、`CLOUDFLARE_ACCOUNT_ID`、`DISCORD_APPLICATION_ID`、`DISCORD_BOT_TOKEN` を設定してください。

`main` への直接 push はできません。変更は PR でマージし、デプロイするときに `main` を `production` へ反映します。

```sh
git fetch origin
git push origin origin/main:production
```

## 開発

```sh
pnpm db:migrate:local && pnpm quiz:sync --local
pnpm dev
pnpm typecheck && pnpm test
```

スキーマを変更したら `pnpm db:generate` でマイグレーションを生成します。
