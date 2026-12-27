import type { MailWithoutFolder } from "@remit/data-ports";
import { deriveMessageId } from "@remit/data-ports/id";
import {
	and,
	asc,
	type Column,
	eq,
	exists,
	gt,
	ne,
	notExists,
	type SQL,
	sql,
} from "drizzle-orm";
import { alias, union } from "drizzle-orm/sqlite-core";
import type { RepositoryDb } from "../db.js";
import { addressTable } from "../schema/i4-address.js";
import { mailboxTable } from "../schema/i4-mailbox.js";
import {
	envelopeAddressTable,
	envelopeTable,
	messageTable,
} from "../schema/message-data.js";
import { threadMessageTable } from "../schema/thread-message.js";

const placed = alias(messageTable, "placed");
const elsewhere = alias(threadMessageTable, "elsewhere");

/** Holds for a mail that stands in no folder, and for a listing without a mail. */
export const hasNoFolder = (db: RepositoryDb, messageId: Column): SQL =>
	notExists(
		db
			.select({ messageId: placed.messageId })
			.from(placed)
			.innerJoin(mailboxTable, eq(mailboxTable.mailboxId, placed.mailboxId))
			.where(eq(placed.messageId, messageId)),
	);

export interface MailWithoutFolderPage {
	mails: MailWithoutFolder[];
	/** Where the next page goes on; none after the last page. */
	last: string | undefined;
}

/**
 * The mail of this person that no folder leads to, by id. The listing, the key
 * of the text and the addresses say whose it is. An account is only known by the
 * key, or by an id that is made from the account and the mail's own Message-ID.
 * An account can be imported by somebody else once it is removed, with the ids of
 * its mail. So mail that somebody else lists too stays, unless it is of an account
 * that was asked for.
 */
export const readMailWithoutFolder = async (
	db: RepositoryDb,
	{
		accountConfigId,
		accountIds,
	}: { accountConfigId: string; accountIds: readonly string[] },
	{ after, limit }: { after: string; limit: number },
): Promise<MailWithoutFolderPage> => {
	const found = union(
		db
			.select({ messageId: threadMessageTable.messageId })
			.from(threadMessageTable)
			.where(
				and(
					eq(threadMessageTable.accountConfigId, accountConfigId),
					gt(threadMessageTable.messageId, after),
					hasNoFolder(db, threadMessageTable.messageId),
				),
			),
		db
			.select({ messageId: messageTable.messageId })
			.from(messageTable)
			.where(
				and(
					gt(messageTable.messageId, after),
					hasNoFolder(db, messageTable.messageId),
				),
			),
	).as("found");
	const rows = await db
		.select({
			messageId: found.messageId,
			listing: threadMessageTable.threadMessageId,
			bodyStorageKey: messageTable.bodyStorageKey,
			messageIdHeader: sql<
				string | null
			>`coalesce(${threadMessageTable.messageIdHeader}, ${envelopeTable.messageIdValue})`,
			hasAddress: sql<number>`${exists(
				db
					.select({ addressId: addressTable.addressId })
					.from(envelopeAddressTable)
					.innerJoin(
						addressTable,
						eq(addressTable.addressId, envelopeAddressTable.addressId),
					)
					.where(
						and(
							eq(envelopeAddressTable.messageId, found.messageId),
							eq(addressTable.accountConfigId, accountConfigId),
						),
					),
			)}`,
			isListedElsewhere: sql<number>`${exists(
				db
					.select({ messageId: elsewhere.messageId })
					.from(elsewhere)
					.where(
						and(
							eq(elsewhere.messageId, found.messageId),
							ne(elsewhere.accountConfigId, accountConfigId),
						),
					),
			)}`,
		})
		.from(found)
		.leftJoin(messageTable, eq(messageTable.messageId, found.messageId))
		.leftJoin(
			threadMessageTable,
			and(
				eq(threadMessageTable.messageId, found.messageId),
				eq(threadMessageTable.accountConfigId, accountConfigId),
			),
		)
		.leftJoin(envelopeTable, eq(envelopeTable.messageId, found.messageId))
		.orderBy(asc(found.messageId))
		.limit(limit);

	const mails = rows.flatMap(
		({
			messageId,
			listing,
			bodyStorageKey,
			messageIdHeader,
			hasAddress,
			isListedElsewhere,
		}) => {
			const isKeptUnder = (prefix: string): boolean =>
				bodyStorageKey?.includes(`accounts/${prefix}/`) ?? false;
			const isOfAccount = accountIds.some(
				(accountId) =>
					isKeptUnder(`${accountConfigId}/${accountId}`) ||
					(messageIdHeader !== null &&
						deriveMessageId(accountId, messageIdHeader) === messageId),
			);
			const isOfPerson =
				isOfAccount ||
				(!isListedElsewhere &&
					(listing !== null ||
						isKeptUnder(accountConfigId) ||
						Boolean(hasAddress)));
			return isOfPerson ? [{ messageId, isOfAccount }] : [];
		},
	);
	return {
		mails,
		last: rows.length === limit ? rows.at(-1)?.messageId : undefined,
	};
};
