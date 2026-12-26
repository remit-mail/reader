-- Every mail in a folder has a UID of its own. The next sync rebuilds a folder in
-- which two different mails share one, and gives each the UID it has on the server.
-- The UID of a mail on its way to another folder is still one of the folder it left.
UPDATE `mailbox` SET `cursor_state` = 'cursor_invalid'
WHERE `cursor_state` = 'normal'
	AND `sync_status` = 'synced'
	AND `mailbox_id` IN (
		SELECT CASE
			WHEN `message`.`original_uid` = `message`.`uid`
				AND `message`.`original_mailbox_id` <> `message`.`mailbox_id`
			THEN `message`.`original_mailbox_id`
			ELSE `message`.`mailbox_id`
		END AS `folder`
		FROM `message`
		JOIN `envelope` ON `envelope`.`message_id` = `message`.`message_id`
		WHERE `message`.`status` <> 'deleted' AND `message`.`uid` > 0
		GROUP BY `folder`, `message`.`uid`
		HAVING count(DISTINCT coalesce(`envelope`.`message_id_value`, '')
			|| ' ' || `envelope`.`date_value`
			|| ' ' || coalesce(`envelope`.`subject`, '')) > 1
	);
