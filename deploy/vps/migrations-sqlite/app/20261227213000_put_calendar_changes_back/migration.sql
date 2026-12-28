UPDATE `calendar` SET `sync_cursor` = '' WHERE `calendar_id` IN (
	SELECT `calendar_id` FROM `calendar_change` WHERE `state` = 'Pending'
);--> statement-breakpoint
UPDATE `calendar_change` SET
	`state` = 'PutBack', `attempt` = NULL, `updated_at` = unixepoch() * 1000,
	`reason` = 'Remit was updated while this change was on its way.'
WHERE `state` = 'Pending';--> statement-breakpoint
UPDATE `calendar_change` SET `state` = 'PutBack' WHERE `state` <> 'PutBack';
