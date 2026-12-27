CREATE TABLE `panels` (
	`message_id` text PRIMARY KEY NOT NULL,
	`channel_id` text NOT NULL,
	`guild_id` text NOT NULL,
	`gate_id` text NOT NULL,
	`rendered_hash` text,
	`claimed_at` integer,
	`attempted_at` integer
);
--> statement-breakpoint
CREATE INDEX `panels_gate_idx` ON `panels` (`guild_id`,`gate_id`);--> statement-breakpoint
ALTER TABLE `gates` ADD `required_role_id` text;--> statement-breakpoint
ALTER TABLE `gates` ADD `paused_at` integer;