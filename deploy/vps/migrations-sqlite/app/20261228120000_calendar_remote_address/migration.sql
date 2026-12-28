ALTER TABLE `calendar` ADD `remote_address` text DEFAULT '' NOT NULL;--> statement-breakpoint
UPDATE `calendar` SET `remote_address` = lower(`remote_calendar_id`) WHERE `source` = 'Connected';--> statement-breakpoint
-- It was the end of the reports, and is now when to ask again: three days before.
UPDATE `calendar` SET `watched_until` = max(0, `watched_until` - 259200000) WHERE `source` = 'Connected';
