import type {
	AccountOpenChangesResponse,
	AccountResponse,
	CreateAccountInput,
	DeleteAccountResponse,
	TestConnectionInput,
	TestConnectionResponse,
	UpdateAccountInput,
} from "@remit/api-openapi-types";
import type { Context } from "openapi-backend";
import {
	createAccountFor,
	deleteAccountFor,
	testConnectionFor,
	triggerAccountSyncSafe,
	updateAccountFor,
} from "../service/account-operations.js";
import { listOpenChangesFor } from "../service/open-changes.js";
import type { QueueName } from "../service/queues.js";
import type {
	AccountDetailOperationIds,
	AccountOpenChangeOperationIds,
	AccountOperationIds,
	HandlerContext,
	OperationHandler,
} from "../types.js";

export { triggerAccountSyncSafe };

export const AccountOperations = {
	AccountOperations_createAccount: async (
		context: Context,
		ctx: HandlerContext<"sync">,
	): Promise<AccountResponse> =>
		createAccountFor(
			ctx.client,
			ctx.identity.accountConfigId,
			context.request.requestBody as CreateAccountInput,
		),
	AccountOperations_testConnection: async (
		context: Context,
		ctx: HandlerContext,
	): Promise<TestConnectionResponse> =>
		testConnectionFor(
			ctx.client,
			ctx.identity.accountConfigId,
			context.request.requestBody as TestConnectionInput,
			ctx.config.providers,
		),
} satisfies Record<
	AccountOperationIds,
	OperationHandler<AccountOperationIds, QueueName>
>;

export const AccountDetailOperations = {
	AccountDetailOperations_updateAccount: async (
		context: Context,
		ctx: HandlerContext<"smtp" | "sync">,
	): Promise<AccountResponse> => {
		const { accountId } = context.request.params as { accountId: string };
		return updateAccountFor(
			ctx.client,
			ctx.identity.accountConfigId,
			accountId,
			context.request.requestBody as UpdateAccountInput,
		);
	},
	AccountDetailOperations_deleteAccount: async (
		context: Context,
		ctx: HandlerContext<"accountFanout">,
	): Promise<DeleteAccountResponse> => {
		const { accountId } = context.request.params as { accountId: string };
		const { confirmation, changesConfirmation } = context.request.query as {
			confirmation?: string;
			changesConfirmation?: string;
		};
		return deleteAccountFor(
			ctx.client,
			ctx.identity.accountConfigId,
			accountId,
			confirmation,
			changesConfirmation,
		);
	},
} satisfies Record<
	AccountDetailOperationIds,
	OperationHandler<AccountDetailOperationIds, QueueName>
>;

export const AccountOpenChangeOperations = {
	AccountOpenChangeOperations_listAccountOpenChanges: async (
		context: Context,
		ctx: HandlerContext,
	): Promise<AccountOpenChangesResponse> => {
		const { accountId } = context.request.params as { accountId: string };
		return listOpenChangesFor(
			ctx.client,
			ctx.identity.accountConfigId,
			accountId,
		);
	},
} satisfies Record<
	AccountOpenChangeOperationIds,
	OperationHandler<AccountOpenChangeOperationIds, QueueName>
>;
