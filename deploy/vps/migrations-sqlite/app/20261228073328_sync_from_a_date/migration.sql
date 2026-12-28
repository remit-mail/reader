-- An account used to read the mail of the last x months, and now it reads mail from one
-- day on. That day is x months before the choice, by the calendar of UTC as before, and
-- the last day of a month that is too short. It begins where it begins first on earth,
-- because the old choice doesn't say where the person lives. The update counts as a new
-- choice, as when a person picks an earlier day: mail from before it that comes back is
-- not new. An account with all mail keeps the time of its choice.
UPDATE `account_setting` SET
	`updated_at` = CASE json_extract(`value`, '$.value') WHEN 0 THEN `updated_at` ELSE unixepoch() * 1000 END,
	`value` = json_object('kind', 'String', 'value',
	CASE json_extract(`value`, '$.value') WHEN 0 THEN '' ELSE min(
		date(`updated_at` / 1000, 'unixepoch',
			'-' || json_extract(`value`, '$.value') || ' months'),
		date(`updated_at` / 1000, 'unixepoch', 'start of month',
			'-' || json_extract(`value`, '$.value') || ' months', '+1 month', '-1 day')
	) || 'T00:00:00+14:00' END)
WHERE `name` LIKE 'AccountSyncMonths#%' AND json_extract(`value`, '$.kind') = 'Number';
