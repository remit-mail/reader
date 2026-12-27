-- A folder lists what the mail server lists there. That is compared when a folder is
-- synced, and a folder without news isn't. So each folder counts as changed once.
UPDATE `mailbox` SET `uid_next` = 1;
