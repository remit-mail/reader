-- A stop right after Send left a mail at `queued` with no job to send it, and
-- nobody could send, edit or delete it. Send now puts the job on the queue
-- first, so this can't happen again. A mail that has waited for an hour is long
-- past every retry of its job, so it goes to `failed`, where the person decides.
UPDATE `outbox_message` SET `status` = 'failed', `last_error` = 'Something went wrong before this message could be sent, so it was not sent. Check that it is still right, then send it again.', `updated_at` = max(`updated_at` + 1, unixepoch() * 1000) WHERE `status` = 'queued' AND `updated_at` < (unixepoch() - 3600) * 1000;
