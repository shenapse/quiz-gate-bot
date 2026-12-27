CREATE TABLE `pack_confirmations` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`pack_id` text NOT NULL,
	`pack_revision` integer NOT NULL,
	`breaking_gates_json` text NOT NULL,
	`upload_json` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `quiz_packs` ADD `revision` integer DEFAULT 1 NOT NULL;