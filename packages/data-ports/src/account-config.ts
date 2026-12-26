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

const findAccountConfig = (
	accountConfig: Pick<AccountConfigCreator, "get">,
	accountConfigId: string,
): Promise<AccountConfigItem | undefined> =>
	accountConfig.get(accountConfigId).catch((err: unknown) => {
		if (err instanceof NotFoundError) return undefined;
		throw err;
	});

/** The AccountConfig row, or nothing when there is none or it is being deleted. */
export const findKeptAccountConfig = async (
	accountConfig: Pick<AccountConfigCreator, "get">,
	accountConfigId: string,
): Promise<AccountConfigItem | undefined> => {
	const existing = await findAccountConfig(accountConfig, accountConfigId);
	return existing?.deletedAt === undefined ? existing : undefined;
};

/**
 * Makes the AccountConfig row when there is none. Its id is derived from the
 * caller's identity, so the row is its own owner: `userId` is the id itself,
 * whichever path materializes it first. A row that is being deleted takes
 * everything that hangs off it along, so nothing new is added to it.
 *
 * A request calls this first, before it waits for anything else, so that all it
 * writes belongs to one row. Each write looks for the row once more.
 */
export const ensureAccountConfig = async (
	accountConfig: AccountConfigCreator,
	accountConfigId: string,
): Promise<AccountConfigItem> => {
	const existing = await findAccountConfig(accountConfig, accountConfigId);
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
