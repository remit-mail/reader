import { AccountRemovedError } from "@remit/data-ports/errors";
import type { DeliveryLimit, ProcessContext } from "./context.js";
import type { WorkerEvent } from "./events.js";
import { handleAppendSentMessage } from "./handlers/append-sent-message.js";
import { handleDeleteAccountObjects } from "./handlers/delete-account-objects.js";
import { handleEmptyTrash } from "./handlers/empty-trash.js";
import { handleEraseMail } from "./handlers/erase-mail.js";
import { handleFlagPush } from "./handlers/flag-push.js";
import { processMailboxManagement } from "./handlers/mailbox-management.js";
import { handleMessageCopy } from "./handlers/message-copy.js";
import { handleMessageDelete } from "./handlers/message-delete.js";
import { handleMessageMove } from "./handlers/message-move.js";
import { handleMoveMail } from "./handlers/move-mail.js";
import { handlePlacementMovePush } from "./handlers/placement-move-push.js";
import { sendCalendarChange } from "./handlers/send-calendar-change.js";
import { syncCalendar } from "./handlers/sync-calendar.js";
import { syncMailboxes } from "./handlers/sync-mailboxes.js";
import { syncMessageBody } from "./handlers/sync-message-body.js";
import { syncMessages } from "./handlers/sync-messages.js";

type AccountEvent = Exclude<WorkerEvent, { type: "DELETE_ACCOUNT_OBJECTS" }>;

export const processEvent = async (
	event: WorkerEvent,
	ctx: ProcessContext,
	receiveCount: number,
	deliveryLimit: DeliveryLimit,
): Promise<void> => {
	if (event.type === "DELETE_ACCOUNT_OBJECTS") {
		return handleDeleteAccountObjects(event, ctx);
	}
	// A removed account's row goes when its purge ends. A job queued before that
	// finds nothing to work on however often it is tried, so it is done.
	const [account] = await ctx.client.account.get([event.accountId]);
	if (!account) {
		ctx.log.warn(
			{ accountId: event.accountId, eventType: event.type },
			"Dropping a job of a removed account",
		);
		return;
	}
	await handleEvent(event, ctx, receiveCount, deliveryLimit).catch(
		(error: unknown) => {
			if (!(error instanceof AccountRemovedError)) throw error;
			ctx.log.warn(
				{ accountId: event.accountId, eventType: event.type },
				"Stopped a sync: its account was removed while it ran",
			);
		},
	);
};

const handleEvent = async (
	event: AccountEvent,
	ctx: ProcessContext,
	receiveCount: number,
	deliveryLimit: DeliveryLimit,
): Promise<void> => {
	switch (event.type) {
		case "SYNC_MAILBOXES":
			return syncMailboxes(event, ctx);
		case "SYNC_CALENDAR":
			return syncCalendar(event, ctx);
		case "PUSH_CALENDAR_CHANGE":
			return sendCalendarChange(event, ctx, receiveCount, deliveryLimit);
		case "SYNC_MESSAGES":
			return syncMessages(event, ctx);
		case "SYNC_MESSAGE_BODY":
			return syncMessageBody(event, ctx, receiveCount);
		case "MAILBOX_CREATE":
		case "MAILBOX_RENAME":
		case "MAILBOX_DELETE":
			return processMailboxManagement(event, ctx, receiveCount, deliveryLimit);
		case "MOVE_MAIL":
			return handleMoveMail(event, ctx, receiveCount);
		case "ERASE_MAIL":
			return handleEraseMail(event, ctx, receiveCount);
		case "MESSAGE_DELETE":
			return handleMessageDelete(event, ctx, receiveCount);
		case "MESSAGE_MOVE":
			return handleMessageMove(event, ctx, receiveCount);
		case "PLACEMENT_MOVE_PUSH":
			return handlePlacementMovePush(event, ctx, receiveCount);
		case "FLAG_PUSH":
			return handleFlagPush(event, ctx, receiveCount);
		case "MESSAGE_COPY":
			return handleMessageCopy(event, ctx, receiveCount);
		case "EMPTY_TRASH":
			return handleEmptyTrash(event, ctx);
		case "APPEND_SENT_MESSAGE":
			return handleAppendSentMessage(event, ctx, receiveCount);
		default:
			throw new Error(`Unknown event type: ${(event as WorkerEvent).type}`);
	}
};
