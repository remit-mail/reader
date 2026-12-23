-- Removing a mailbox used to delete its outbox and its folders, but not the rows
-- that hang off them. An invitation in the outbox left its recipient and text.
DELETE FROM `outbox_scheduling_part` WHERE `outbox_message_id` NOT IN (SELECT `outbox_message_id` FROM `outbox_message`);--> statement-breakpoint
DELETE FROM `mailbox_special_use_entry` WHERE `mailbox_id` NOT IN (SELECT `mailbox_id` FROM `mailbox`);--> statement-breakpoint
DELETE FROM `mailbox_attribute_entry` WHERE `mailbox_id` NOT IN (SELECT `mailbox_id` FROM `mailbox`);--> statement-breakpoint
DELETE FROM `mailbox_flag` WHERE `mailbox_id` NOT IN (SELECT `mailbox_id` FROM `mailbox`);
