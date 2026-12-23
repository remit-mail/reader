-- A removed mailbox used to keep its row, with the password, the sign-in token
-- and the settings. These statements take them out of the mailboxes that were
-- removed before. The bare row stays: it is what leads a purge that still runs,
-- and the erase of the whole account, to mail that is left.
--
-- A folder's settings carry only the folder's id. Here they can be told apart
-- only when no mailbox is left. Otherwise the host drops them, because it can
-- also read the mail database.
DELETE FROM `account_setting` WHERE EXISTS (
	SELECT 1 FROM `account` AS `removed`
	WHERE `removed`.`account_config_id` = `account_setting`.`account_config_id`
		AND `removed`.`deleted_at` IS NOT NULL
		AND (
			instr(`account_setting`.`name`, '#' || `removed`.`account_id`) > 0
			OR (
				`account_setting`.`name` = 'DefaultInvitationSenderAccountId'
				AND `account_setting`.`value`->>'value' = `removed`.`account_id`
			)
			OR (
				`account_setting`.`name` LIKE 'Mailbox%#%'
				AND NOT EXISTS (
					SELECT 1 FROM `account` AS `kept`
					WHERE `kept`.`account_config_id` = `removed`.`account_config_id`
						AND `kept`.`deleted_at` IS NULL
				)
			)
		)
);--> statement-breakpoint
-- The copy an import keeps of its file holds the settings of each mailbox in it.
-- An import may have put them on a mailbox that was already here under another
-- id, so an entry also counts by its address, unless its own id is still in use.
UPDATE `config_import` SET `document` = json_set(`document`, '$.accounts', json((
	SELECT json_group_array(json(`entry`.`value`))
	FROM json_each(`config_import`.`document`, '$.accounts') AS `entry`
	WHERE NOT EXISTS (
		SELECT 1 FROM `account` AS `removed`
		WHERE `removed`.`account_config_id` = `config_import`.`account_config_id`
			AND `removed`.`deleted_at` > `config_import`.`created_at`
			AND (
				`removed`.`account_id` = `entry`.`value`->>'accountId'
				OR (
					lower(trim(`removed`.`email`)) = lower(trim(`entry`.`value`->>'email'))
					AND NOT EXISTS (
						SELECT 1 FROM `account` AS `kept`
						WHERE `kept`.`account_id` = `entry`.`value`->>'accountId'
							AND `kept`.`deleted_at` IS NULL
					)
				)
			)
	)
))) WHERE EXISTS (
	SELECT 1 FROM `account` AS `removed`
	WHERE `removed`.`account_config_id` = `config_import`.`account_config_id`
		AND `removed`.`deleted_at` > `config_import`.`created_at`
);--> statement-breakpoint
UPDATE `config_import` SET `unresolved_refs` = (
	SELECT json_group_array(json(`ref`.`value`))
	FROM json_each(`config_import`.`unresolved_refs`) AS `ref`
	WHERE `ref`.`value`->>'accountId' NOT IN (
		SELECT `account_id` FROM `account` WHERE `deleted_at` IS NOT NULL
	)
) WHERE `state` = 'Pending'
	AND `account_config_id` IN (SELECT `account_config_id` FROM `account` WHERE `deleted_at` IS NOT NULL);--> statement-breakpoint
UPDATE `config_import` SET `state` = 'Complete', `completed_at` = unixepoch() * 1000
WHERE `state` = 'Pending' AND json_array_length(`unresolved_refs`) = 0
	AND `account_config_id` IN (SELECT `account_config_id` FROM `account` WHERE `deleted_at` IS NOT NULL);--> statement-breakpoint
UPDATE `account` SET
	`username` = '',
	`email` = '',
	`auth_type` = 'password',
	`synced_services` = '["Mail"]',
	`granted_scopes` = '[]',
	`password_hash` = NULL,
	`oauth_refresh_token_hash` = NULL,
	`oauth_token_updated_at` = NULL,
	`imap_host` = '',
	`imap_port` = 0,
	`imap_tls` = 0,
	`imap_start_tls` = 0,
	`smtp_enabled` = 0,
	`smtp_host` = '',
	`smtp_port` = 0,
	`smtp_tls` = 0,
	`smtp_start_tls` = 0,
	`smtp_username` = '',
	`smtp_password_hash` = NULL,
	`last_error` = NULL
WHERE `deleted_at` IS NOT NULL;
