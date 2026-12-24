CREATE TABLE `outbox_draft_key` (
	`outbox_message_id` text PRIMARY KEY,
	`account_config_id` text NOT NULL,
	`created_at` integer NOT NULL
);
