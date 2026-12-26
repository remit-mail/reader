import type {
	AccountConfigDescription,
	AccountConfigItem,
	CreateAccountConfigInput,
	ResultList,
	UpdateAccountConfigInput,
} from "../types.js";

/** One removal of an account config. A later one has another `deletedAt`. */
export type AccountConfigRemoval = Required<
	Pick<AccountConfigItem, "accountConfigId" | "deletedAt">
>;

export interface IAccountConfigRepository {
	create(input: CreateAccountConfigInput): Promise<AccountConfigItem>;
	get(accountConfigId: string): Promise<AccountConfigItem>;
	get(accountConfigIds: string[]): Promise<AccountConfigItem[]>;
	update(
		accountConfigId: string,
		input: UpdateAccountConfigInput,
	): Promise<AccountConfigItem>;
	/** Deletes the row only while it still carries the mark of this removal. */
	delete({ accountConfigId, deletedAt }: AccountConfigRemoval): Promise<void>;
	deleteMany(accountConfigIds: string[]): Promise<void>;
	listByUser(
		userId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<AccountConfigItem>>;
	describe(accountConfigId: string): Promise<AccountConfigDescription>;
	listAll(): Promise<AccountConfigItem[]>;
}
