ALTER TABLE `gates` ADD `extra_role_ids_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `gates` ADD `remove_role_ids_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `gates` ADD `roles_revision` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `quiz_sessions` ADD `extra_role_ids_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `quiz_sessions` ADD `remove_role_ids_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `quiz_sessions` ADD `roles_revision` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `quiz_sessions` ADD `role_progress_json` text DEFAULT '{}' NOT NULL;