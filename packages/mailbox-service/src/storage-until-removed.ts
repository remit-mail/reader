import type { IAccountRepository } from "@remit/data-ports";
import { AccountRemovedError } from "@remit/data-ports/errors";
import type { StorageReference, StorageService } from "@remit/storage-service";

/** Throws `AccountRemovedError` when the person removed the account. */
export const refuseRemoved =
	(accounts: Pick<IAccountRepository, "get">) =>
	async (accountId: string): Promise<void> => {
		const [account] = await accounts.get([accountId]);
		if (!account || account.deletedAt !== undefined) {
			throw new AccountRemovedError(accountId);
		}
	};

/**
 * The storage, with every file of a mail kept only while its account is there. A
 * removal marks the account or deletes its row before it deletes the files. So a
 * file from before that goes with the removal, and a later one is deleted here.
 */
export const storageUntilRemoved = (
	storage: StorageService,
	stopWhenRemoved: (accountId: string) => Promise<void>,
): StorageService => {
	const keeping =
		<Params extends { accountId: string }>(
			store: (params: Params) => Promise<StorageReference>,
		) =>
		async (params: Params): Promise<StorageReference> => {
			const stored = await store(params);
			await stopWhenRemoved(params.accountId).catch(async (error: unknown) => {
				if (error instanceof AccountRemovedError) {
					await storage.deleteKeys([stored.storageKey]);
				}
				throw error;
			});
			return stored;
		};
	return {
		...storage,
		storeMessageBody: keeping((params) => storage.storeMessageBody(params)),
		storeParsedBody: keeping((params) => storage.storeParsedBody(params)),
		storeBodyPart: keeping((params) => storage.storeBodyPart(params)),
		storeOutboxAttachment: keeping((params) =>
			storage.storeOutboxAttachment(params),
		),
	};
};
