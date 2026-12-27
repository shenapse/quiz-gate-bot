ALTER TABLE `gates` ADD `fail_action` text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE `gates` ADD `fail_role_ids_json` text DEFAULT '[]' NOT NULL;