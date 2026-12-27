ALTER TABLE `gates` ADD `revision` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `quiz_sessions` ADD `gate_revision` integer;--> statement-breakpoint
ALTER TABLE `quiz_sessions` ADD `role_id` text;--> statement-breakpoint
-- 開始後にゲートが変更されていないと確認できる受験だけを引き継ぐ。それ以外は NULL のままにし、
-- 受験中なら最初からやり直し、合格ならロールの再取得を不可とする（別のロールを付与しないため）
UPDATE `quiz_sessions` SET `gate_revision` = 1
WHERE `status` = 'in_progress' AND EXISTS (
	SELECT 1 FROM `gates` WHERE `gates`.`id` = `quiz_sessions`.`gate_id` AND `gates`.`updated_at` < `quiz_sessions`.`started_at`
);--> statement-breakpoint
UPDATE `quiz_sessions` SET `role_id` = (
	SELECT `gates`.`role_id` FROM `gates` WHERE `gates`.`id` = `quiz_sessions`.`gate_id` AND `gates`.`updated_at` < `quiz_sessions`.`started_at`
)
WHERE `status` = 'passed' AND `is_preview` = 0;
