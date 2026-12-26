-- Every mail in a folder has a UID of its own. The next sync rebuilds a folder in
-- which two different mails share one, and gives each the UID it has on the server.
UPDATE `mailbox` SET `cursor_state` = 'cursor_invalid'
WHERE `cursor_state` = 'normal'
	AND `sync_status` = 'synced'
	AND EXISTS (
		SELECT 1 FROM `message`
		JOIN `envelope` ON `envelope`.`message_id` = `message`.`message_id`
		WHERE `message`.`mailbox_id` = `mailbox`.`mailbox_id`
			AND `message`.`status` = 'active'
			AND `message`.`uid` > 0
		GROUP BY `message`.`uid`
		HAVING count(DISTINCT coalesce(`envelope`.`message_id_value`, '') || `envelope`.`date_value`) > 1
	);
