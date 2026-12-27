-- The row of a mail says in which folder and at which number the mail server has it.
-- `status` says whether a change of it waits, and nothing else says so. The jobs of the
-- release before this one are not carried out, so no change waits any more, and the
-- person sees each mail where the server has it.
UPDATE `message` SET `mailbox_id` = `original_mailbox_id`
WHERE `status` IN ('moving', 'deleting') AND `original_uid` = `uid`
	AND `original_mailbox_id` IN (SELECT `mailbox_id` FROM `mailbox`);
--> statement-breakpoint
-- A released app shows "Not moved" and "Not deleted" only beside `pending`.
UPDATE `message` SET `status` = 'active', `sync_status` = 'pending',
	`original_uid` = NULL, `abandoned_mutation` = 'none'
WHERE `status` <> 'active' OR `sync_status` <> 'pending'
	OR `original_uid` IS NOT NULL OR `abandoned_mutation` = 'copy';
--> statement-breakpoint
UPDATE `thread_message` SET `is_deleted` = 0, `mailbox_id` = `message`.`mailbox_id`
FROM `message` WHERE `message`.`message_id` = `thread_message`.`message_id`
	AND (`thread_message`.`is_deleted` = 1 OR `thread_message`.`mailbox_id` <> `message`.`mailbox_id`);
--> statement-breakpoint
-- A job of the old release can still have reached the server. So each folder is compared
-- with it once more, which also finds mail that isn't where its row says.
UPDATE `mailbox` SET `cursor_state` = 'cursor_invalid';
