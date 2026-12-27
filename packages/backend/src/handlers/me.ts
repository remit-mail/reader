import type {
	AccountExportRequestResponse,
	AccountOpenChangesResponse,
	CreateExportResponse,
	DeleteAccountConfigResponse,
	DeleteMeInput,
	QuarantineListResponse,
	VipSuggestionsResponse,
} from "@remit/api-openapi-types";
import { BadRequestError } from "@remit/data-ports/errors";
import { logger } from "@remit/logger";
import type { Context } from "openapi-backend";
import {
	createExportFor,
	getExportFor,
	listQuarantineFor,
	listVipSuggestionsFor,
} from "../service/me-operations.js";
import {
	listAllOpenChangesFor,
	removingSeenChanges,
} from "../service/open-changes.js";
import type { QueueName } from "../service/queues.js";
import type {
	HandlerContext,
	MeOperationIds,
	OperationHandler,
} from "../types.js";

export const MeOperations = {
	MeOperations_listVipSuggestions: async (
		_context: Context,
		ctx: HandlerContext,
	): Promise<VipSuggestionsResponse> =>
		listVipSuggestionsFor(ctx.client, ctx.identity.accountConfigId),
	MeOperations_listQuarantine: async (
		_context: Context,
		ctx: HandlerContext,
	): Promise<QuarantineListResponse> =>
		listQuarantineFor(ctx.client, ctx.identity.accountConfigId),
	MeOperations_deleteMe: async (
		context: Context,
		ctx: HandlerContext<"accountFanout">,
	): Promise<DeleteAccountConfigResponse> => {
		const accountConfigId = ctx.identity.accountConfigId;

		const { confirmEmail } = context.request
			.requestBody as Partial<DeleteMeInput>;
		const callerEmail = ctx.identity.email;

		if (typeof confirmEmail !== "string" || confirmEmail.trim() === "") {
			throw new BadRequestError("confirmEmail is required");
		}

		if (confirmEmail.toLowerCase() !== callerEmail.toLowerCase()) {
			throw new BadRequestError(
				"confirmEmail does not match your account email",
			);
		}

		await removingSeenChanges(
			ctx.client,
			{ accountConfigId },
			context.request.query.changesConfirmation as string | undefined,
			(changeIds) =>
				ctx.client.calendarStore.commit([
					{ kind: "RemoveAccountConfig", accountConfigId, changeIds },
				]),
		);

		await ctx.client.queues.accountFanout.send({
			body: {
				type: "AccountDelete",
				accountConfigId,
				userId: ctx.identity.sub,
			},
		});

		// biome-ignore lint/plugin/no-logger-info: account deletion is an audit-grade signal
		logger.info({ accountConfigId }, "Account deletion initiated");

		return {
			statusCode: 202,
			message: "Account deletion initiated",
		};
	},
	MeOperations_listMyOpenChanges: async (
		_context: Context,
		ctx: HandlerContext,
	): Promise<AccountOpenChangesResponse> =>
		listAllOpenChangesFor(ctx.client, ctx.identity.accountConfigId),
	MeOperations_createExport: async (
		_context: Context,
		ctx: HandlerContext<"accountFanout">,
	): Promise<CreateExportResponse> =>
		createExportFor(ctx.client, ctx.identity.accountConfigId, ctx.identity.sub),
	MeOperations_getExport: async (
		context: Context,
		ctx: HandlerContext,
	): Promise<AccountExportRequestResponse> =>
		getExportFor(
			ctx.client,
			ctx.identity.accountConfigId,
			context.request.params.exportId as string,
		),
} satisfies Record<MeOperationIds, OperationHandler<MeOperationIds, QueueName>>;
