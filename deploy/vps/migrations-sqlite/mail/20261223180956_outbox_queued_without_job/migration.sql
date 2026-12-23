-- A stop right after Send left a mail at `queued` with no job to send it, and
-- nobody could send, edit or delete it. Send now puts the job on the queue
-- first, so this can't happen again. Versions up to 0.12 could also put a mail
-- back to `queued` after an earlier try had got through, and nothing in the row
-- tells the two apart. So it goes to `unfiled` without `sent_at`: it may have
-- been sent, and the person decides. A job that still turns up does nothing,
-- because only `queued` is an order to send.
UPDATE `outbox_message` SET `status` = 'unfiled', `sent_at` = NULL, `last_error` = 'This message was stuck on Queued, and it may already have been delivered. Check with the recipient before sending it again.', `updated_at` = max(`updated_at` + 1, unixepoch() * 1000) WHERE `status` = 'queued' AND `updated_at` < (unixepoch() - 3600) * 1000;
