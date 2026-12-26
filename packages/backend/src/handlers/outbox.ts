import type {
	CreateOutboxMessageInput,
	UpdateOutboxMessageInput,
} from "@remit/api-openapi-types";
import type { OutboxMessageItem } from "@remit/data-ports";
import type { Context } from "openapi-backend";
import {
	createOutboxMessageFor,
	deleteOutboxMessageFor,
	getOutboxMessageFor,
	listOutboxMessagesFor,
	sendOutboxMessageFor,
	updateOutboxMessageFor,
} from "../service/outbox-operations.js";
import type { QueueName } from "../service/queues.js";
import type {
	HandlerContext,
	OperationHandler,
	OutboxAttachmentOperationIds,
	OutboxDetailOperationIds,
	OutboxOperationIds,
} from "../types.js";
import { readIfMatch } from "./calendar-event.js";
import {
	completeOutboxAttachment,
	copyOutboxAttachment,
	mintOutboxAttachment,
	renewOutboxAttachment,
} from "./outbox-attachment.js";
import { toArray } from "./unified-threads.js";

const mayHaveArrivedOf = (context: Context): "Send" | "Refuse" =>
	(context.request.query as { mayHaveArrived?: boolean }).mayHaveArrived ===
	false
		? "Refuse"
		: "Send";

/** The `updatedAt` of the draft the caller read. No version, or `*`, asks nothing. */
const readUpdatedAtOf = (context: Context): number | undefined => {
	const version = readIfMatch(context)?.replace(/^W\/|"/g, "");
	return version && version !== "*" ? Number(version) : undefined;
};

export const OutboxOperations = {
	OutboxOperations_createOutboxMessage: async (
		context: Context,
		ctx: HandlerContext<"smtp">,
	) =>
		createOutboxMessageFor(
			ctx.client,
			ctx.config,
			ctx.identity.accountConfigId,
			context.request.requestBody as CreateOutboxMessageInput,
		),

	OutboxOperations_listOutboxMessages: async (
		context: Context,
		ctx: HandlerContext,
	) => {
		const { continuationToken, status } = context.request.query as {
			continuationToken?: string;
			status?: OutboxMessageItem["status"] | OutboxMessageItem["status"][];
		};
		return listOutboxMessagesFor(
			ctx.client,
			ctx.config,
			ctx.identity.accountConfigId,
			continuationToken,
			toArray(status),
		);
	},
} satisfies Record<
	OutboxOperationIds,
	OperationHandler<OutboxOperationIds, QueueName>
>;

export const OutboxDetailOperations = {
	OutboxDetailOperations_getOutboxMessage: async (
		context: Context,
		ctx: HandlerContext,
	) =>
		getOutboxMessageFor(
			ctx.client,
			ctx.config,
			ctx.identity.accountConfigId,
			(context.request.params as { outboxMessageId: string }).outboxMessageId,
		),

	OutboxDetailOperations_updateOutboxMessage: async (
		context: Context,
		ctx: HandlerContext<"smtp">,
	) =>
		updateOutboxMessageFor(
			ctx.client,
			ctx.config,
			ctx.identity.accountConfigId,
			(context.request.params as { outboxMessageId: string }).outboxMessageId,
			context.request.requestBody as UpdateOutboxMessageInput,
			mayHaveArrivedOf(context),
			readUpdatedAtOf(context),
		),

	OutboxDetailOperations_deleteOutboxMessage: async (
		context: Context,
		ctx: HandlerContext<"smtp">,
	) => {
		await deleteOutboxMessageFor(
			ctx.client,
			ctx.identity.accountConfigId,
			(context.request.params as { outboxMessageId: string }).outboxMessageId,
		);
		return { statusCode: 204 };
	},

	OutboxDetailOperations_sendOutboxMessage: async (
		context: Context,
		ctx: HandlerContext<"smtp">,
	) =>
		sendOutboxMessageFor(
			ctx.client,
			ctx.config,
			ctx.identity.accountConfigId,
			(context.request.params as { outboxMessageId: string }).outboxMessageId,
			mayHaveArrivedOf(context),
			(context.request.query as { withoutOriginal?: boolean }).withoutOriginal,
		),

	OutboxDetailOperations_mintOutboxAttachment: mintOutboxAttachment,
	OutboxDetailOperations_copyOutboxAttachment: copyOutboxAttachment,
} satisfies Record<
	OutboxDetailOperationIds,
	OperationHandler<OutboxDetailOperationIds, QueueName>
>;

export const OutboxAttachmentOperations = {
	OutboxAttachmentOperations_renewOutboxAttachment: renewOutboxAttachment,
	OutboxAttachmentOperations_completeOutboxAttachment: completeOutboxAttachment,
} satisfies Record<
	OutboxAttachmentOperationIds,
	OperationHandler<OutboxAttachmentOperationIds, QueueName>
>;
