-- `uid_next` used to be written by the mailbox sweep, before message sync had
-- applied anything, so an existing value cannot show what was applied. Reset it
-- so the next round syncs each folder once and message sync records its own.
-- A folder with a mod-sequence cursor does not need it: that cursor was always
-- message sync's own.
UPDATE `mailbox` SET `uid_next` = 1 WHERE `highest_modseq` = '0';
