-- A search streams one page of matches in date order. A document's rowid starts
-- with the second its message was sent in, so FTS5 reads matches in that order
-- without sorting them. The prefix index makes a term of up to three characters one
-- lookup, where it was a merge of every word that starts with it. The ids of
-- the thread message, the account config and the mailbox are indexed, so a
-- search is scoped and a document found by MATCH.
--
-- The table is dropped and created again empty; the migrate step rebuilds it
-- from the mail database, since its document count no longer matches the thread
-- messages. It holds nothing the mail database does not.
DROP TABLE IF EXISTS thread_message_fts;
--> statement-breakpoint
CREATE VIRTUAL TABLE thread_message_fts USING fts5(
	thread_message_id,
	account_config_id,
	mailbox_id,
	sent_date UNINDEXED,
	list_id UNINDEXED,
	subject,
	sender,
	body,
	tokenize='unicode61 remove_diacritics 2',
	prefix='1 2 3'
);
