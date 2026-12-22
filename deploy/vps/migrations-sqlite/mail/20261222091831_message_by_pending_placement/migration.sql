DROP INDEX IF EXISTS `message_flag_push_by_mailbox_id`;--> statement-breakpoint
CREATE INDEX `message_by_pending_placement` ON `message` (`updated_at`) WHERE status IN ('moving', 'deleting');