import type { RemitClient } from "@remit/backend/client";
import type { AccountItem, MailboxItem, RowPlacement } from "@remit/data-ports";
import { MailboxSyncStatus } from "@remit/domain-enums";
import {
	isCursorRebuildNeeded,
	isFolderMutationInFlight,
} from "@remit/mailbox-service";
import type { EmitEvent } from "../emit.js";
import { requestSearch } from "./departed-message.js";

type Client = Pick<RemitClient, "mailbox" | "mailboxLock" | "message">;

/** The entry in the lock store that says that a search for the mail of a gone folder has yet to end. */
export const SEARCH_PENDING = "GONE_FOLDER_SEARCH_PENDING";

/** Only for a search that never came to its end. */
const SEARCH_PENDING_TTL_SECONDS = 60 * 60;

/** The folders that the mail server no longer has and whose mail still has a row. */
export const listGoneFolders = (
	{ mailbox }: Pick<RemitClient, "mailbox">,
	{ accountId }: AccountItem,
): Promise<MailboxItem[]> =>
	mailbox.findBySyncStatus(accountId, MailboxSyncStatus.gone);

/** A mail of this folder that no search has settled yet. */
export const mailToSearchIn = async (
	{ message }: Pick<RemitClient, "message">,
	mailboxId: string,
): Promise<RowPlacement | undefined> =>
	(
		await message.listActivePlacements(mailboxId, "Any", "Asked", { limit: 1 })
	)[0];

export const endGoneFolderSearch = (
	{ mailboxLock }: Pick<RemitClient, "mailboxLock">,
	{ accountId }: AccountItem,
	mailboxId: string,
): Promise<void> =>
	mailboxLock.releaseLock(accountId, mailboxId, SEARCH_PENDING, mailboxId);

/**
 * Whether all that this folder held was read. A folder that the server refuses, or
 * that a change of ours is still on, has nothing that a sync could read now.
 */
const isReadInFull = ({
	statusRefused,
	syncStatus,
	cursorState,
	lastMessageSyncAt,
	initialSyncCompletedAt = 0,
}: MailboxItem): boolean =>
	statusRefused ||
	isFolderMutationInFlight({ syncStatus }) ||
	(!isCursorRebuildNeeded(cursorState) &&
		initialSyncCompletedAt > 0 &&
		initialSyncCompletedAt >= lastMessageSyncAt);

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
): Promise<void> => {
	const { accountId } = account;
	for (const folder of gone) await client.mailbox.deleteOnceEmpty(folder);
	if (!folders.every(isReadInFull)) return;
	for (const { mailboxId } of gone) {
		const mail = await mailToSearchIn(client, mailboxId);
		if (!mail) continue;
		// A host can keep a lock until its release, also when its time is over.
		const last = await client.mailboxLock.get(
			accountId,
			mailboxId,
			SEARCH_PENDING,
		);
		if (last && last.ttl < Math.floor(Date.now() / 1000)) {
			await endGoneFolderSearch(client, account, mailboxId);
		}
		const isFirst = await client.mailboxLock.tryAcquireLock(
			mailboxId,
			SEARCH_PENDING,
			accountId,
			mailboxId,
			SEARCH_PENDING_TTL_SECONDS,
		);
		if (!isFirst) continue;
		await requestSearch(emit, account, mail.messageId, {
			departedFrom: mailboxId,
		});
	}
};
