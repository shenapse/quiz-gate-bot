import { existsSync } from "node:fs";
import { setupCommand } from "../src/discord/commands";

// 既に設定済みの環境変数は上書きされない
if (existsSync(".dev.vars")) process.loadEnvFile(".dev.vars");

const { DISCORD_APPLICATION_ID, DISCORD_BOT_TOKEN, DISCORD_GUILD_ID } = process.env;
if (!DISCORD_APPLICATION_ID || !DISCORD_BOT_TOKEN) {
  console.error("Set DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN in the environment or .dev.vars.");
  process.exit(1);
}

const scope = DISCORD_GUILD_ID ? `/guilds/${DISCORD_GUILD_ID}` : "";
const response = await fetch(`https://discord.com/api/v10/applications/${DISCORD_APPLICATION_ID}${scope}/commands`, {
  method: "PUT",
  headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" },
  body: JSON.stringify([setupCommand]),
});
if (!response.ok) {
  console.error(`Registration failed (HTTP ${response.status}): ${await response.text()}`);
  process.exit(1);
}
console.log(`Registered /setup (${DISCORD_GUILD_ID ? `server ${DISCORD_GUILD_ID}` : "global"}).`);
