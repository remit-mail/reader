-- The row of a mail says in which folder and at which number the mail server has it, and
-- the list says in which folder the person wants it. The release before this one wrote
-- the wished folder in the row of a change that waits, and the folder on the server
-- beside it. A job of that release can still have reached the server, so both folders
-- are compared with it once more.
UPDATE `mailbox` SET `cursor_state` = 'cursor_invalid'
WHERE `mailbox_id` IN (SELECT `mailbox_id` FROM `message` WHERE `status` <> 'active')
	OR `mailbox_id` IN (SELECT `original_mailbox_id` FROM `message` WHERE `status` <> 'active');
--> statement-breakpoint
-- An erase that waits is not carried out: its mail is listed where the server has it.
UPDATE `message` SET `mailbox_id` = `original_mailbox_id`
WHERE `status` = 'deleting' AND `original_uid` = `uid`
	AND `original_mailbox_id` IN (SELECT `mailbox_id` FROM `mailbox` WHERE `sync_status` <> 'gone');
--> statement-breakpoint
UPDATE `thread_message` SET `is_deleted` = 0, `mailbox_id` = `message`.`mailbox_id`
FROM `message` WHERE `message`.`message_id` = `thread_message`.`message_id`
	AND (`thread_message`.`is_deleted` = 1 OR `thread_message`.`mailbox_id` <> `message`.`mailbox_id`);
--> statement-breakpoint
-- A move that waits goes on: the list keeps the wished folder. The round that reads the
-- folder on the server again sends its job.
UPDATE `message` SET `mailbox_id` = `original_mailbox_id`
WHERE `status` = 'moving' AND `original_uid` = `uid`
	AND `original_mailbox_id` IN (SELECT `mailbox_id` FROM `mailbox` WHERE `sync_status` <> 'gone');
--> statement-breakpoint
-- A released app shows "Not moved" and "Not deleted" only beside `pending`.
UPDATE `message` SET `status` = CASE WHEN EXISTS (
		SELECT 1 FROM `thread_message` WHERE `thread_message`.`message_id` = `message`.`message_id`
			AND `thread_message`.`mailbox_id` <> `message`.`mailbox_id`
	) THEN 'moving' ELSE 'active' END,
	`sync_status` = 'pending', `original_uid` = NULL, `abandoned_mutation` = 'none'
WHERE `status` <> 'active' OR `sync_status` <> 'pending'
	OR `original_uid` IS NOT NULL OR `abandoned_mutation` = 'copy';
