import { MailboxSyncStatus } from "@remit/domain-enums";
import type { MailboxItem } from "./types.js";

/**
 * Whether the mail server has confirmed this folder and nothing is changing it.
 * A durable reference a person makes binds only to a settled folder
 * (imap-mutations R2: wait).
 */
export const isSettledFolderStatus = (
	syncStatus: MailboxItem["syncStatus"],
): syncStatus is typeof MailboxSyncStatus.synced =>
	syncStatus === MailboxSyncStatus.synced;

/**
 * Whether the mail server holds this folder at `fullPath` and no change to it
 * is in flight. A refused rename or delete ends here too: the folder is still
 * where it was. A refused create also ends as `failed`, but its row never got
 * anything from the server.
 */
export const isFolderOnServer = (
	folder: Pick<
		MailboxItem,
		"syncStatus" | "pendingPath" | "uidValidity" | "statusRefused"
	>,
): boolean =>
	isSettledFolderStatus(folder.syncStatus) ||
	(folder.syncStatus === MailboxSyncStatus.failed &&
		(folder.pendingPath !== undefined ||
			folder.uidValidity !== 0 ||
			folder.statusRefused));
