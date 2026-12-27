import type { RemitClient } from "@remit/backend/client";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { MailboxSyncStatus } from "@remit/domain-enums";
import {
	isFolderMutationInFlight,
	isReadToTheEnd,
} from "@remit/mailbox-service";
import type { ImapWorkerConfig } from "../context.js";
import type { EmitEvent } from "../emit.js";
import { requestSearch } from "./departed-message.js";

type Client = Pick<RemitClient, "mailbox" | "mailboxLock" | "message">;

/**
 * The entry in the lock store that says that a search for the mail of a gone folder was
 * asked for. No search releases it, because one can go on in several jobs. It goes
 * with the row of the folder, or when its time is over and mail is left to search for.
 */
export const SEARCH_PENDING = "GONE_FOLDER_SEARCH_PENDING";

const SEARCH_PENDING_TTL_SECONDS = 60 * 60;

/** The folders that the mail server no longer has and whose mail still has a row. */
export const listGoneFolders = (
	{ mailbox }: Pick<RemitClient, "mailbox">,
	{ accountId }: AccountItem,
): Promise<MailboxItem[]> =>
	mailbox.findBySyncStatus(accountId, MailboxSyncStatus.gone);

/**
 * Whether a sync has nothing to read in this folder first. It can't read one that the
 * server refuses, or that a change of ours is still on.
 */
const needsNoSyncFirst = (folder: MailboxItem): boolean =>
	folder.statusRefused ||
	isFolderMutationInFlight(folder) ||
	isReadToTheEnd(folder);

/**
 * Asks for the one search for the mail of a folder that is gone. `gone` are the
 * folders that already were when this folder sync began, `folders` the ones that
 * are there now.
 *
 * The syncs of the other folders go first, because they take the row along of each
 * mail that they see (imap-mutations R3). A folder that was renamed is a new folder
 * to them. So a search waits until every folder was read in full, and it is never in
 * the folder sync that found the folder gone.
 *
 * A row that a search left in doubt isn't searched for again.
 */
export const searchGoneFolders = async (
	client: Client,
	emit: EmitEvent,
	account: AccountItem,
	gone: readonly MailboxItem[],
	folders: readonly MailboxItem[],
	{ isDepartedMailSearched }: Pick<ImapWorkerConfig, "isDepartedMailSearched">,
): Promise<void> => {
	const { accountId } = account;
	for (const folder of gone) await client.mailbox.deleteOnceEmpty(folder);
	if (!isDepartedMailSearched || !folders.every(needsNoSyncFirst)) return;
	for (const { mailboxId } of gone) {
		// A host can keep a lock until its release, also when its time is over.
		const last = await client.mailboxLock.get(
			accountId,
			mailboxId,
			SEARCH_PENDING,
		);
		if (last && last.ttl < Math.floor(Date.now() / 1000)) {
			await client.mailboxLock.releaseLock(
				accountId,
				mailboxId,
				SEARCH_PENDING,
				mailboxId,
			);
		}
		const isFirst = await client.mailboxLock.tryAcquireLock(
			mailboxId,
			SEARCH_PENDING,
			accountId,
			mailboxId,
			SEARCH_PENDING_TTL_SECONDS,
		);
		if (!isFirst) continue;
		// Asked last, because it reads every row that stays in doubt.
		const [mail] = await client.message.listActivePlacements(
			mailboxId,
			"Any",
			"Asked",
			{ limit: 1 },
		);
		if (!mail) continue;
		await requestSearch(emit, account, mail.messageId, {
			departedFrom: mailboxId,
		});
	}
};
