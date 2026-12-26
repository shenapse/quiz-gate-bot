CREATE TABLE `gates` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`slug` text NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`role_id` text NOT NULL,
	`pass_type` text DEFAULT 'all' NOT NULL,
	`pass_threshold` integer DEFAULT 100 NOT NULL,
	`cooldown_seconds` integer DEFAULT 600 NOT NULL,
	`shuffle_questions` integer DEFAULT true NOT NULL,
	`shuffle_choices` integer DEFAULT true NOT NULL,
	`show_explanations` integer DEFAULT false NOT NULL,
	`rules_json` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gates_guild_slug_uq` ON `gates` (`guild_id`,`slug`);--> statement-breakpoint
CREATE TABLE `questions` (
	`id` text PRIMARY KEY NOT NULL,
	`pack_id` text NOT NULL,
	`question_key` text NOT NULL,
	`category` text NOT NULL,
	`type` text NOT NULL,
	`prompt` text NOT NULL,
	`choices_json` text NOT NULL,
	`answers_json` text NOT NULL,
	`explanation` text,
	`difficulty` text,
	`enabled` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`pack_id`) REFERENCES `quiz_packs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `questions_pack_key_uq` ON `questions` (`pack_id`,`question_key`);--> statement-breakpoint
CREATE INDEX `questions_category_idx` ON `questions` (`category`);--> statement-breakpoint
CREATE TABLE `quiz_packs` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`difficulty` text,
	`source_url` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
-- drizzle-kit は式中のカンマを正しく出力できないため手動で修正
CREATE UNIQUE INDEX `quiz_packs_owner_slug_uq` ON `quiz_packs` (COALESCE(guild_id, '__builtin__'),`slug`);--> statement-breakpoint
CREATE TABLE `quiz_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`gate_id` text,
	`is_preview` integer DEFAULT false NOT NULL,
	`preview_label` text,
	`status` text DEFAULT 'in_progress' NOT NULL,
	`questions_snapshot_json` text NOT NULL,
	`answers_json` text NOT NULL,
	`current_index` integer DEFAULT 0 NOT NULL,
	`score` integer DEFAULT 0 NOT NULL,
	`total` integer NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`gate_id`) REFERENCES `gates`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `quiz_sessions_lookup_idx` ON `quiz_sessions` (`guild_id`,`user_id`,`gate_id`,`status`,`finished_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `quiz_sessions_active_uq` ON `quiz_sessions` (`guild_id`,`user_id`,`gate_id`) WHERE status = 'in_progress' AND is_preview = 0;