ALTER TABLE `outbox_message` ADD `may_have_arrived_at` integer;
--> statement-breakpoint
-- Nothing in a mail from before this column says whether an earlier send of it
-- can have arrived, so each one may have. A draft without `last_error` was never
-- handed to a send. `created_at` can't be the claim of a send, so a refusal of
-- one that is busy right now doesn't clear it.
UPDATE `outbox_message` SET `may_have_arrived_at` = `created_at` WHERE `status` <> 'draft' OR `last_error` IS NOT NULL;
