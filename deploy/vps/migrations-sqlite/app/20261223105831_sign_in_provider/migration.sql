CREATE TABLE `calendar_change` (
	`calendar_object_id` text PRIMARY KEY NOT NULL,
	`calendar_id` text NOT NULL,
	`account_config_id` text NOT NULL,
	`account_id` text NOT NULL,
	`recurrence_id` text DEFAULT '' NOT NULL,
	`change_id` text NOT NULL,
	`kind` text NOT NULL,
	`state` text DEFAULT 'Pending' NOT NULL,
	`base_ical_data` text DEFAULT '' NOT NULL,
	`ical_data` text DEFAULT '' NOT NULL,
	`attempt` text,
	`reason` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `account` ADD `provider` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `account` ADD `provider_account_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `calendar` ADD `account_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `calendar` ADD `remote_calendar_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `calendar` ADD `sync_cursor` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `calendar` ADD `read_only` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `account_by_provider_account` ON `account` (`account_config_id`,`provider`,`provider_account_id`) WHERE provider_account_id <> '' AND deleted_at IS NULL;--> statement-breakpoint
CREATE INDEX `calendar_change_by_state` ON `calendar_change` (`state`,`updated_at`);--> statement-breakpoint
CREATE INDEX `calendar_change_by_account_config` ON `calendar_change` (`account_config_id`,`account_id`);