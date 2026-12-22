CREATE TABLE `junk_rescue` (
	`junk_rescue_id` text PRIMARY KEY,
	`account_id` text NOT NULL,
	`message_id_header` text NOT NULL,
	`created_at` integer NOT NULL
);
