-- A change that waits is not made any more. Its mail is listed where the mail server has
-- it, a read mark and a star are what the server has, and a folder shows why it failed.
UPDATE `thread_message` SET `mailbox_id` = `message`.`mailbox_id`, `is_deleted` = 0
FROM `message` WHERE `message`.`message_id` = `thread_message`.`message_id`
	AND `message`.`status` IN ('moving', 'deleting');
--> statement-breakpoint
UPDATE `message` SET `abandoned_mutation` = iif(`status` = 'moving', 'move', 'delete'), `status` = 'active',
	`original_mailbox_id` = NULL, `moved_by_remit` = 0, `filter_move` = NULL
WHERE `status` IN ('moving', 'deleting');
--> statement-breakpoint
UPDATE `thread_message` SET `is_read` = EXISTS (
	SELECT 1 FROM `message_flag` WHERE `message_flag`.`message_id` = `thread_message`.`message_id` AND `flag_name` = '\Seen'
)
WHERE `message_id` IN (SELECT `message_id` FROM `message_flag_push` WHERE `flag_name` = '\Seen');
--> statement-breakpoint
UPDATE `thread_message` SET `has_stars` = EXISTS (
	SELECT 1 FROM `message_flag` WHERE `message_flag`.`message_id` = `thread_message`.`message_id` AND `flag_name` = '\Flagged'
)
WHERE `message_id` IN (SELECT `message_id` FROM `message_flag_push` WHERE `flag_name` = '\Flagged');
--> statement-breakpoint
UPDATE `thread_message` SET `star` = iif(`has_stars`, 'yellow', 'none')
WHERE `message_id` IN (SELECT `message_id` FROM `message_flag_push` WHERE `flag_name` = '\Flagged');
--> statement-breakpoint
DELETE FROM `message_flag_push`;
--> statement-breakpoint
UPDATE `mailbox` SET `sync_status` = 'failed',
	`sync_failure_reason` = 'Remit was updated while this change was on its way.'
WHERE `sync_status` IN ('pending', 'deleting');
--> statement-breakpoint
UPDATE `outbox_message` SET
	`last_error` = 'This account needs its password before it can send. Open Settings → Accounts and enter it, then send this message again.'
WHERE `status` = 'blocked' AND `last_error` LIKE '% This message then goes out by itself.';
