ALTER TABLE `quiz_sessions` ADD `details_cleared_at` integer;--> statement-breakpoint
CREATE INDEX `quiz_sessions_expiry_idx` ON `quiz_sessions` (`started_at`) WHERE is_preview = 1 OR status = 'in_progress';--> statement-breakpoint
CREATE INDEX `quiz_sessions_details_idx` ON `quiz_sessions` (`finished_at`) WHERE is_preview = 0 AND status <> 'in_progress' AND details_cleared_at IS NULL;--> statement-breakpoint
CREATE INDEX `pack_confirmations_created_idx` ON `pack_confirmations` (`created_at`);