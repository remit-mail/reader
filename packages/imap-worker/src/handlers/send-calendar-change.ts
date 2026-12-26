import { requestCalendarSync } from "@remit/backend/calendar-refresh";
import type { PushCalendarChangeEvent } from "@remit/data-ports/calendar-events";
import { AccountService } from "@remit/domain-enums";
import { resolveAccessToken } from "@remit/mailbox-service/account-credentials";
import { movedCards } from "../calendar-invitation.js";
import {
	findChangeOf,
	leaveChangeUnconfirmed,
	sendOpenChange,
} from "../calendar-send.js";
import type { DeliveryLimit, ProcessContext } from "../context.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { hasSignInEnded } from "./sync-calendar.js";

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
	{ client, oauth, log }: ProcessContext,
	receiveCount: number,
	deliveryLimit: DeliveryLimit,
): Promise<void> => {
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
	const needsRead = await sendOpenChange(
		{
			client,
			tokenOf: (signIn) =>
				resolveAccessToken(
					accountId,
					AccountService.Calendar,
					signIn,
					buildLifecycleDeps(client.secrets, client.account, oauth),
				),
			log,
		},
		event,
	).catch(async (error: unknown) => {
		if (hasSignInEnded(error)) {
			log.warn(
				{ accountId, calendarObjectId },
				"The sign-in that sends this change has ended",
			);
			return false;
		}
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
