-- Every mail in a folder has a UID of its own. Where two different mails share one,
-- the next sync rebuilds every folder of the account, and gives each mail the UID it
-- has on the server. A server numbers all folders of an account again at once, and
-- not every folder still shows it.
-- The UID of a mail on its way to another folder is still one of the folder it left.
UPDATE `mailbox` SET `cursor_state` = 'cursor_invalid'
WHERE `cursor_state` = 'normal' AND `account_id` IN (
	SELECT `account_id` FROM `mailbox` WHERE `mailbox_id` IN (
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
	)
);
