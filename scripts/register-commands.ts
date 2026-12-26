import { existsSync } from "node:fs";
import { quizAdminCommand } from "../src/discord/commands";

// 既に設定済みの環境変数は上書きされない
if (existsSync(".dev.vars")) process.loadEnvFile(".dev.vars");

const { DISCORD_APPLICATION_ID, DISCORD_BOT_TOKEN, DISCORD_GUILD_ID } = process.env;
if (!DISCORD_APPLICATION_ID || !DISCORD_BOT_TOKEN) {
  console.error("DISCORD_APPLICATION_ID と DISCORD_BOT_TOKEN を環境変数か .dev.vars に設定してください。");
  process.exit(1);
}

const scope = DISCORD_GUILD_ID ? `/guilds/${DISCORD_GUILD_ID}` : "";
const response = await fetch(`https://discord.com/api/v10/applications/${DISCORD_APPLICATION_ID}${scope}/commands`, {
  method: "PUT",
  headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" },
  body: JSON.stringify([quizAdminCommand]),
});
if (!response.ok) {
  console.error(`登録に失敗しました (HTTP ${response.status}): ${await response.text()}`);
  process.exit(1);
}
console.log(`/quiz-admin を登録しました（${DISCORD_GUILD_ID ? `サーバー ${DISCORD_GUILD_ID}` : "グローバル"}）。`);
