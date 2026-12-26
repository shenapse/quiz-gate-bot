CREATE TABLE `alert_mentions` (
	`guild_id` text NOT NULL,
	`key` text NOT NULL,
	`mentioned_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `key`)
);
--> statement-breakpoint
CREATE TABLE `guild_settings` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`log_channel_id` text,
	`alert_role_id` text,
	`updated_at` integer NOT NULL
);
