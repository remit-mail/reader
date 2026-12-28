DROP INDEX IF EXISTS `message_placement_move_by_account_id`;--> statement-breakpoint
DROP TABLE `body_structure_refetch`;--> statement-breakpoint
DROP TABLE `message_placement_move`;--> statement-breakpoint
ALTER TABLE `message_flag_push` DROP COLUMN `state`;--> statement-breakpoint
ALTER TABLE `message` DROP COLUMN `sync_status`;--> statement-breakpoint
ALTER TABLE `message` DROP COLUMN `original_uid`;--> statement-breakpoint
ALTER TABLE `thread_message` DROP COLUMN `uid`;