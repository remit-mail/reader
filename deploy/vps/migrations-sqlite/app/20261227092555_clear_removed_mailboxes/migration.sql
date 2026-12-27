DELETE FROM `account_setting` WHERE EXISTS (
	SELECT 1 FROM `account` AS `removed`
	WHERE `removed`.`account_config_id` = `account_setting`.`account_config_id`
		AND `removed`.`deleted_at` IS NOT NULL
		AND instr(`account_setting`.`name`, '#' || `removed`.`account_id`) > 0
);--> statement-breakpoint
UPDATE `account` SET
	`username` = '', `email` = '', `password_hash` = NULL, `oauth_refresh_token_hash` = NULL,
	`granted_scopes` = '[]', `imap_host` = '', `smtp_host` = '', `smtp_username` = '',
	`smtp_password_hash` = NULL, `last_error` = NULL
WHERE `deleted_at` IS NOT NULL;
