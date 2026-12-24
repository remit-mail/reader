import type { CalendarSchedulingSend } from "@remit/api-openapi-types";
import {
	buildSchedulingMessage,
	type SchedulingSends,
	saysTheSame,
	schedulingBody,
	schedulingSubject,
} from "@remit/calendar-service";
import type {
	AccountItem,
	IOutboxMessageRepository,
	IOutboxSchedulingPartRepository,
	OutboxMessageItem,
	OutboxSchedulingPartItem,
} from "@remit/data-ports";
import { CalendarInviteMethod, OutboxMessageStatus } from "@remit/domain-enums";
import type { OutboxQueueService } from "@remit/mailbox-service";

export type SchedulingOutbox = Pick<
	OutboxQueueService,
	"storeScheduled" | "sendScheduled" | "dropScheduled"
>;

interface CalendarSendsDeps {
	now: () => Date;
	outbox: SchedulingOutbox;
	outboxMessage: Pick<IOutboxMessageRepository, "get">;
	outboxSchedulingPart: Pick<
		IOutboxSchedulingPartRepository,
		"listByCalendarObject"
	>;
}

type Sends = SchedulingSends<Pick<AccountItem, "accountId" | "email">>;
type Part = Pick<
	OutboxSchedulingPartItem,
	"calendarObjectId" | "recipient" | "method" | "sequence" | "icalData"
>;

interface UnsentMessage {
	part: Part;
	row: OutboxMessageItem;
}

const messagesOf = (
	deps: CalendarSendsDeps,
	accountConfigId: string,
	{ from, plans }: Sends,
) =>
	Promise.all(
		plans.map(async (plan) => {
			const message = await buildSchedulingMessage(plan.icalData, {
				method: plan.method,
				now: deps.now(),
				attendee: plan.attendee,
				recurrenceId: plan.recurrenceId,
				collectionTimezone: plan.collectionTimezone,
			});
			const subject = schedulingSubject(
				plan.method,
				message.summary,
				plan.answer,
			);
			return {
				message: {
					accountId: from.accountId,
					accountConfigId,
					fromAddress: from.email,
					toAddresses: [plan.recipient.email],
					subject,
					textBody: schedulingBody(subject, message.icalData),
				},
				part: {
					calendarObjectId: plan.calendarObjectId,
					recipient: plan.recipient.email,
					method: plan.method,
					sequence: message.sequence,
					icalData: message.icalData,
				},
			};
		}),
	);

const unsentAbout = async (
	deps: CalendarSendsDeps,
	accountConfigId: string,
	calendarObjectId: string,
): Promise<UnsentMessage[]> => {
	const parts = await deps.outboxSchedulingPart.listByCalendarObject(
		accountConfigId,
		calendarObjectId,
	);
	const rows = await deps.outboxMessage.get(
		accountConfigId,
		parts.map((part) => part.outboxMessageId),
	);
	const unsent = new Map(
		rows
			.filter((row) => row.status === OutboxMessageStatus.failed)
			.map((row) => [row.outboxMessageId, row]),
	);
	return parts.flatMap((part) => {
		const row = unsent.get(part.outboxMessageId);
		return row ? [{ part, row }] : [];
	});
};

/**
 * Whether a guest who gets `next` has no use for `earlier`. An invitation and a
 * cancellation are about the whole event. An answer can be about one date, so it
 * only takes the place of the same answer.
 */
const isOvertaken = async (earlier: Part, next: Part): Promise<boolean> => {
	if (earlier.recipient !== next.recipient) return false;
	const { Reply } = CalendarInviteMethod;
	if (earlier.method !== Reply && next.method !== Reply) return true;
	return (
		earlier.method === next.method &&
		(await saysTheSame(earlier.icalData, next.icalData))
	);
};

const overtakenBy = async (
	deps: CalendarSendsDeps,
	accountConfigId: string,
	next: readonly Part[],
): Promise<string[]> => {
	const overtaken: string[] = [];
	for (const id of new Set(next.map((part) => part.calendarObjectId))) {
		const about = next.filter((part) => part.calendarObjectId === id);
		for (const { part, row } of await unsentAbout(deps, accountConfigId, id)) {
			const answers = await Promise.all(
				about.map((one) => isOvertaken(part, one)),
			);
			if (answers.includes(true)) overtaken.push(row.outboxMessageId);
		}
	}
	return overtaken;
};

const send = async (
	deps: CalendarSendsDeps,
	stored: readonly UnsentMessage[],
): Promise<CalendarSchedulingSend[]> => {
	const rows = await deps.outbox.sendScheduled(stored.map(({ row }) => row));
	return rows.map((row, index) => ({
		email: stored[index].part.recipient,
		outboxMessageId: row.outboxMessageId,
		method: stored[index].part.method as CalendarSchedulingSend["method"],
		status: row.status,
	}));
};

/**
 * Saves an event with the messages it owes its guests.
 *
 * All messages are stored first, as not sent, and are queued once the event is
 * saved. So a saved event has the message of every guest, and one that wasn't
 * saved has sent none. They take the place of earlier messages to the same
 * guests that never went out.
 *
 * `isUnsaved` tells whether the event is still as it was after `save` failed.
 * Only then the messages go. Otherwise the event may be saved after all, and the
 * same edit again sends them.
 */
export const saveAndSend = async <T extends { ok: boolean }>(
	deps: CalendarSendsDeps,
	accountConfigId: string,
	sends: Sends | null,
	save: () => Promise<T>,
	isUnsaved: (error: unknown) => Promise<boolean>,
): Promise<{ saved: T; sends: CalendarSchedulingSend[] }> => {
	if (!sends) return { saved: await save(), sends: [] };
	const messages = await messagesOf(deps, accountConfigId, sends);
	const parts = messages.map(({ part }) => part);
	const overtaken = await overtakenBy(deps, accountConfigId, parts);
	const rows = await deps.outbox.storeScheduled(messages);
	const drop = () =>
		deps.outbox.dropScheduled(
			accountConfigId,
			rows.map((row) => row.outboxMessageId),
		);
	const saved = await save().catch(async (error: unknown) => {
		if (await isUnsaved(error)) await drop();
		throw error;
	});
	if (!saved.ok) {
		await drop();
		return { saved, sends: [] };
	}
	await deps.outbox.dropScheduled(accountConfigId, overtaken);
	return {
		saved,
		sends: await send(
			deps,
			rows.map((row, index) => ({ row, part: parts[index] })),
		),
	};
};

/** Queues the stored messages about an event that never went out and are still owed. */
export const sendUnsent = async (
	deps: CalendarSendsDeps,
	accountConfigId: string,
	calendarObjectId: string,
	isOwed: (part: Part) => boolean | Promise<boolean>,
): Promise<CalendarSchedulingSend[]> => {
	const owed = new Map<string, UnsentMessage>();
	for (const unsent of await unsentAbout(
		deps,
		accountConfigId,
		calendarObjectId,
	)) {
		if (await isOwed(unsent.part)) owed.set(unsent.part.recipient, unsent);
	}
	return send(deps, [...owed.values()]);
};
