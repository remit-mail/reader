import { ConflictError, NotFoundError } from "./errors.js";
import type { IAccountConfigRepository } from "./interfaces/account-config.js";
import type { AccountConfigItem, CreateAccountConfigInput } from "./types.js";

export interface AccountConfigCreator {
	get: (accountConfigId: string) => Promise<AccountConfigItem>;
	create: (input: CreateAccountConfigInput) => Promise<AccountConfigItem>;
}

const keptConfig = (config: AccountConfigItem): AccountConfigItem => {
	if (config.deletedAt === undefined) return config;
	throw new ConflictError(
		"This Remit account is still being deleted. Try again when that is done.",
	);
};

/**
 * Makes the AccountConfig row when there is none. Its id is derived from the
 * caller's identity, so the row is its own owner: `userId` is the id itself,
 * whichever path materializes it first. A row that is being deleted takes
 * everything that hangs off it along, so nothing new is added to it.
 *
 * A write that hangs off the row looks for it once more. So a request calls this
 * first, before it waits for anything else: called later, it can make the row
 * again for somebody whose removal ended while the request ran.
 */
export const ensureAccountConfig = async (
	accountConfig: AccountConfigCreator,
	accountConfigId: string,
): Promise<AccountConfigItem> => {
	const existing = await accountConfig
		.get(accountConfigId)
		.catch((err: unknown) => {
			if (err instanceof NotFoundError) return undefined;
			throw err;
		});
	if (existing) return keptConfig(existing);

	return accountConfig
		.create({ accountConfigId, userId: accountConfigId })
		.catch(async (err: unknown) => {
			if (err instanceof ConflictError)
				return keptConfig(await accountConfig.get(accountConfigId));
			throw err;
		});
};

/**
 * Marks the AccountConfig row as deleted, which starts its removal. Somebody who
 * only ever used what needs no row gets one that has the mark from the start: the
 * removal goes by it.
 */
export const markAccountConfigDeleted = async (
	accountConfig: Pick<IAccountConfigRepository, "create" | "update">,
	accountConfigId: string,
): Promise<void> => {
	const mark = { state: "deleting" as const, deletedAt: Date.now() };
	await accountConfig
		.create({ accountConfigId, userId: accountConfigId, ...mark })
		.catch((err: unknown) => {
			if (err instanceof ConflictError)
				return accountConfig.update(accountConfigId, mark);
			throw err;
		});
};
