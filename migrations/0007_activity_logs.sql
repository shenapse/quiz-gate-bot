ALTER TABLE `guild_settings` ADD `attempt_log_channel_id` text;--> statement-breakpoint
ALTER TABLE `guild_settings` ADD `admin_log_channel_id` text;--> statement-breakpoint
ALTER TABLE `quiz_sessions` ADD `grant_failure_logged_at` integer;