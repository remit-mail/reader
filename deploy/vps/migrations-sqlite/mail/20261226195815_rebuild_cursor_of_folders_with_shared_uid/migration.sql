-- Until #1739 a rebuild gave only the first 100 mails of a folder the UID they
-- had now. The others kept their old one, which can name another mail. Two mails
-- with one UID show such a folder, and the next sync rebuilds it.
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
