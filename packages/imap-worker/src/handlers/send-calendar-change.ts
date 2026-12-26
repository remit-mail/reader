import { requestCalendarSync } from "@remit/backend/calendar-refresh";
import type { PushCalendarChangeEvent } from "@remit/data-ports/calendar-events";
import { movedCards } from "../calendar-invitation.js";
import {
	findChangeOf,
	leaveChangeUnconfirmed,
	sendOpenChange,
} from "../calendar-send.js";
import { withCalendarToken } from "../calendar-token.js";
import type { DeliveryLimit, ProcessContext } from "../context.js";

export { leaveChangeUnconfirmed } from "../calendar-send.js";

/**
 * Sends one change of a person to their connected calendar, and then starts a
 * read of it: a read that met the pending change kept its old cursor.
 *
 * What fails is tried again by the queue. After the last delivery the change
 * waits for the person. One that waits for a new sign-in uses up no delivery.
 */
export const sendCalendarChange = async (
	event: PushCalendarChangeEvent,
	ctx: ProcessContext,
	receiveCount: number,
	deliveryLimit: DeliveryLimit,
): Promise<void> => {
	const { client, log } = ctx;
	const { accountId, accountConfigId, calendarObjectId } = event;
	const lastDelivery = receiveCount >= (await deliveryLimit());
	const change = await findChangeOf(client.calendarStore, event);
	if (!change) return;
	if (change.calendarObjectId !== calendarObjectId) {
		// The job was cut off after it found the event of an invitation.
		await client.calendarStore.commit(
			await movedCards(
				client.calendarStore,
				accountConfigId,
				calendarObjectId,
				change.calendarObjectId,
			),
		);
	}
	const needsRead = await withCalendarToken(accountId, ctx, (tokenOf) =>
		sendOpenChange({ client, tokenOf, log }, event),
	).catch(async (error: unknown) => {
		if (lastDelivery) await leaveChangeUnconfirmed(client, event, log);
		throw error;
	});
	if (!needsRead) return;
	await requestCalendarSync(client.queues.calendar, {
		accountId,
		accountConfigId,
		calendarId: change.calendarId,
		requestedAt: Date.now(),
	});
};
