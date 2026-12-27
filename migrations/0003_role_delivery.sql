CREATE TABLE `panel_posts` (
	`gate_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`claimed_at` integer NOT NULL,
	PRIMARY KEY(`gate_id`, `channel_id`),
	FOREIGN KEY (`gate_id`) REFERENCES `gates`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `quiz_sessions` ADD `grant_status` text;--> statement-breakpoint
ALTER TABLE `quiz_sessions` ADD `grant_claimed_at` integer;