ALTER TABLE `gates` ADD `orphaned_at` integer;--> statement-breakpoint
ALTER TABLE `gates` ADD `orphan_notices` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `gates` ADD `orphan_notice_tried_at` integer;--> statement-breakpoint
ALTER TABLE `gates` ADD `keep_without_panels` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `gates_orphaned_idx` ON `gates` (`orphaned_at`) WHERE orphaned_at IS NOT NULL;--> statement-breakpoint
ALTER TABLE `panel_posts` ADD `unrecorded` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `panels` ADD `checked_at` integer;--> statement-breakpoint
ALTER TABLE `panels` ADD `missing_at` integer;--> statement-breakpoint
ALTER TABLE `panels` ADD `check_denied` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `panels_check_idx` ON `panels` (`checked_at`);--> statement-breakpoint
CREATE INDEX `panels_missing_idx` ON `panels` (`missing_at`) WHERE missing_at IS NOT NULL;