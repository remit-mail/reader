ALTER TABLE `calendar` ADD `remote_address` text DEFAULT '' NOT NULL;--> statement-breakpoint
UPDATE `calendar` SET `remote_address` = lower(`remote_calendar_id`) WHERE `source` = 'Connected';
