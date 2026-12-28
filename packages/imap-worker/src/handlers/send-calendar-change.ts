import { requestCalendarSync } from "@remit/backend/calendar-refresh";
import type { PushCalendarChangeEvent } from "@remit/data-ports/calendar-events";
import { putChangeBack, sendOpenChange } from "../calendar-send.js";
import { withCalendarToken } from "../calendar-token.js";
import type { DeliveryLimit, ProcessContext } from "../context.js";

export { putChangeBack } from "../calendar-send.js";

/**
 * Sends one change of a person to their connected calendar, and then starts a
 * read of it.
 *
 * What fails is tried again by the queue. After the last delivery, or once
 * the sign-in ended, the event goes back to what the provider has.
 */
export const sendCalendarChange = async (
	event: PushCalendarChangeEvent,
	ctx: ProcessContext,
	receiveCount: number,
	deliveryLimit: DeliveryLimit,
): Promise<void> => {
	const { client, log } = ctx;
	const { accountId, accountConfigId } = event;
	const calendarId = await withCalendarToken(accountId, ctx, (tokenOf) =>
		sendOpenChange({ client, tokenOf, log }, event),
	).catch(async (error: unknown) => {
		if (receiveCount >= (await deliveryLimit())) {
			await putChangeBack(client, event);
		}
		throw error;
	});
	if (calendarId === null) await putChangeBack(client, event);
	if (!calendarId) return;
	await requestCalendarSync(client.queues.calendar, {
		accountId,
		accountConfigId,
		calendarId,
		requestedAt: Date.now(),
	});
};
