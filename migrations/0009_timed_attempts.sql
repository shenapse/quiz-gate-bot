ALTER TABLE `gates` ADD `time_limit_seconds` integer;--> statement-breakpoint
ALTER TABLE `quiz_sessions` ADD `expires_at` integer;--> statement-breakpoint
ALTER TABLE `quiz_sessions` ADD `end_reason` text;--> statement-breakpoint
ALTER TABLE `quiz_sessions` ADD `timeout_log_pending` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `quiz_sessions_deadline_idx` ON `quiz_sessions` (`expires_at`) WHERE is_preview = 0 AND status = 'in_progress' AND expires_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX `quiz_sessions_timeout_log_idx` ON `quiz_sessions` (`finished_at`) WHERE timeout_log_pending = 1;