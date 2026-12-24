/**
 * Every folder of an account, compared between the mail server and Remit.
 *
 * A flow that moves, deletes, sends or flags mail ends with
 * `await expectSameFolders(api, run)`. A spec that knows where its own mail has
 * to be asserts that first: two sides that lost the same mail are also the same.
 */
import { expect } from "@playwright/test";
import type { ApiClient } from "./api.js";
import {
	type FolderContents,
	inFolderOrder,
	listServerFolders,
} from "./imap.js";
import type { IsolatedAccount } from "./provision.js";

/** Every folder as Remit lists it, in the shape of `listServerFolders`. */
export const listRemitFolders = async (
	api: ApiClient,
	accountId: string,
): Promise<FolderContents> => {
	const folders: FolderContents = {};
	for (const { mailboxId, fullPath } of await api.listMailboxes(accountId)) {
		folders[fullPath] = inFolderOrder(
			(await api.searchThreads(mailboxId)).map((mail) => ({
				subject: mail.subject ?? "",
				isRead: mail.isRead ?? false,
				isStarred: mail.hasStars ?? false,
			})),
		);
	}
	return folders;
};

/**
 * Sync until every folder holds the same mail on both sides, read and starred
 * the same way. A failure shows the difference, with the server as what was
 * expected.
 */
export const expectSameFolders = (
	api: ApiClient,
	{ accountId, imapUser }: Pick<IsolatedAccount, "accountId" | "imapUser">,
): Promise<void> =>
	expect(async () => {
		await api.completeSyncRound(accountId);
		expect(await listRemitFolders(api, accountId)).toEqual(
			await listServerFolders(imapUser),
		);
	}).toPass({ timeout: 60_000 });
