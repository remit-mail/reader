import type {
	AccountExportRequestItem,
	CreateAccountExportRequestInput,
	ResultList,
	UpdateAccountExportRequestInput,
} from "../types.js";

export interface IAccountExportRequestRepository {
	create(
		input: CreateAccountExportRequestInput,
	): Promise<AccountExportRequestItem>;
	get(accountExportRequestId: string): Promise<AccountExportRequestItem>;
	/**
	 * Change a request that is not `Ready` yet. A `Ready` request is final: it
	 * stays as it is, and the answer is that request.
	 */
	update(
		accountExportRequestId: string,
		input: UpdateAccountExportRequestInput,
	): Promise<AccountExportRequestItem>;
	listByAccountConfig(
		accountConfigId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<AccountExportRequestItem>>;
}
