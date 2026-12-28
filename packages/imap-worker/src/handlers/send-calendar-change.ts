import { requestCalendarSync } from "@remit/backend/calendar-refresh";
import type { PushCalendarChangeEvent } from "@remit/data-ports/calendar-events";
import { AnswerLostError } from "@remit/mail-oauth-service";
import {
	EarlierChangeError,
	putChangeBack,
	sendOpenChange,
} from "../calendar-send.js";
import { withCalendarToken } from "../calendar-token.js";
import type { ProcessContext } from "../context.js";

export { putChangeBack } from "../calendar-send.js";

/**
 * Sends one change of a person to their connected calendar, and then starts a
 * read of it. When that fails, the event goes back at once to what the provider has.
 */
export const sendCalendarChange = async (
	event: PushCalendarChangeEvent,
	ctx: ProcessContext,
): Promise<void> => {
	const { client, log } = ctx;
	const { accountId, accountConfigId } = event;
	const send = () =>
		withCalendarToken(accountId, ctx, (tokenOf) =>
			sendOpenChange({ client, tokenOf, log }, event),
		);
	const sentTo = await send()
		.catch((error: unknown) => {
			if (!(error instanceof AnswerLostError)) throw error;
			// The change can be there. So this only looks, and sends nothing.
			return send();
		})
		.catch((error: unknown) => {
			if (error instanceof EarlierChangeError) throw error;
			log.error(
				{ accountId, changeId: event.changeId, error },
				"A calendar change was not made; it is put back",
			);
			return null;
		});
	const calendarId = sentTo ?? (await putChangeBack(client, event));
	if (!calendarId) return;
	await requestCalendarSync(client.queues.calendar, {
		accountId,
		accountConfigId,
		calendarId,
		requestedAt: Date.now(),
	});
};
