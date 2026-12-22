import { MailboxSyncStatus } from "@remit/domain-enums";
import type { MailboxItem } from "./types.js";

/**
 * Whether the mail server has confirmed this folder and nothing is changing it.
 * A durable reference binds only to a settled folder (imap-mutations R2: wait).
 */
export const isSettledFolderStatus = (
	syncStatus: MailboxItem["syncStatus"],
): syncStatus is typeof MailboxSyncStatus.synced =>
	syncStatus === MailboxSyncStatus.synced;
