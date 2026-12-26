import type { IAccountRepository } from "@remit/data-ports";
import { AccountRemovedError } from "@remit/data-ports/errors";
import type { StorageReference, StorageService } from "@remit/storage-service";

/**
 * The storage, with every file of a mail kept only while its account is there. A
 * removal marks the account or deletes its row before it deletes the files. So a
 * file from before that goes with the removal, and a later one is deleted here.
 *
 * An account that was imported again keeps its id, and its mails keep their keys.
 * A file under such a key is that account's, so it stays. `mayStore` is where a job
 * from before the import stops, before it writes over one.
 */
export const storageUntilRemoved = (
	storage: StorageService,
	accounts: Pick<IAccountRepository, "get">,
	mayStore: () => Promise<void> = async () => {},
): StorageService => {
	const keeping =
		<Params extends { accountId: string }>(
			store: (params: Params) => Promise<StorageReference>,
		) =>
		async (params: Params): Promise<StorageReference> => {
			await mayStore();
			const stored = await store(params);
			const [account] = await accounts.get([params.accountId]);
			if (account && account.deletedAt === undefined) return stored;
			await storage.deleteKeys([stored.storageKey]);
			throw new AccountRemovedError(params.accountId);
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
