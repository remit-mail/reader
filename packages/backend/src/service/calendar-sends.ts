import type { CalendarSchedulingSend } from "@remit/api-openapi-types";
import {
	buildSchedulingMessage,
	isAboutOneDate,
	messageSubjectOf,
	type SchedulingSends,
	schedulingSubject,
	whenInWords,
} from "@remit/calendar-service";
import {
	type AccountItem,
	type IOutboxMessageRepository,
	type IOutboxSchedulingPartRepository,
	mayHaveArrived,
	type OutboxMessageItem,
	type OutboxSchedulingPartItem,
} from "@remit/data-ports";
import { CalendarOvertakenError } from "@remit/data-ports/errors";
import { CalendarInviteMethod, OutboxMessageStatus } from "@remit/domain-enums";
import type { OutboxQueueService } from "@remit/mailbox-service";

export type SchedulingOutbox = Pick<
	OutboxQueueService,
	"storeScheduled" | "sendScheduled" | "dropScheduled" | "inCalendarTurn"
>;

interface EventMailDeps {
	outboxMessage: Pick<IOutboxMessageRepository, "get">;
	outboxSchedulingPart: Pick<
		IOutboxSchedulingPartRepository,
		"listByCalendarObject"
	>;
}

interface CalendarSendsDeps extends EventMailDeps {
	now: () => Date;
	outbox: SchedulingOutbox;
}

type Sends = SchedulingSends<Pick<AccountItem, "accountId" | "email">>;
type Part = Pick<
	OutboxSchedulingPartItem,
	"calendarObjectId" | "recipient" | "method" | "sequence" | "icalData"
>;

interface EventMail {
	part: Part;
	row: OutboxMessageItem;
}

const messagesOf = (
	deps: CalendarSendsDeps,
	accountConfigId: string,
	{ from, plans }: Sends,
) => {
	/** By event: every guest gets the same one, and a long series takes a while. */
	const texts = new Map<string, Promise<string>>();
	return Promise.all(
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
			const text =
				texts.get(plan.icalData) ??
				whenInWords(message.icalData, plan.collectionTimezone);
			texts.set(plan.icalData, text);
			return {
				message: {
					accountId: from.accountId,
					accountConfigId,
					fromAddress: from.email,
					toAddresses: [plan.recipient.email],
					subject,
					textBody: `${subject}\n${await text}`,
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
};

/** The mails about an event that are in the outbox. */
export const mailsAbout = async (
	deps: EventMailDeps,
	accountConfigId: string,
	calendarObjectId: string,
): Promise<EventMail[]> => {
	const parts = await deps.outboxSchedulingPart.listByCalendarObject(
		accountConfigId,
		calendarObjectId,
	);
	if (parts.length === 0) return [];
	const rows = await deps.outboxMessage.get(
		accountConfigId,
		parts.map((part) => part.outboxMessageId),
	);
	const byId = new Map(rows.map((row) => [row.outboxMessageId, row]));
	return parts.flatMap((part) => {
		const row = byId.get(part.outboxMessageId);
		return row ? [{ part, row }] : [];
	});
};

export const sendOf = ({ part, row }: EventMail): CalendarSchedulingSend => ({
	email: part.recipient,
	outboxMessageId: row.outboxMessageId,
	method: part.method as CalendarSchedulingSend["method"],
	status: row.status,
});

/** The mails about an event that certainly didn't arrive. Any other is the person's to send again. */
const unsentAbout = async (
	deps: CalendarSendsDeps,
	accountConfigId: string,
	calendarObjectId: string,
): Promise<EventMail[]> => {
	const mails = await mailsAbout(deps, accountConfigId, calendarObjectId);
	return mails.filter(
		({ row }) =>
			row.status === OutboxMessageStatus.failed && !mayHaveArrived(row),
	);
};

const isReply = ({ method }: Part): boolean =>
	method === CalendarInviteMethod.Reply;

/**
 * Whether a guest who gets `next` has no use for `earlier`, which is about the
 * same `calendarObjectId`. An invitation stays when `next` cancels one date of
 * it, because the guest still has to get the other dates. A cancellation stays
 * when `next` is about a newer event under that id, because the guest still has
 * the older one. An answer stays when `next` answers for another date.
 */
const isOvertaken = async (earlier: Part, next: Part): Promise<boolean> =>
	earlier.recipient === next.recipient &&
	isReply(earlier) === isReply(next) &&
	((earlier.method === CalendarInviteMethod.Request &&
		!(await isAboutOneDate(next.icalData))) ||
		(await messageSubjectOf(earlier.icalData)) ===
			(await messageSubjectOf(next.icalData)));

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
	stored: readonly EventMail[],
): Promise<CalendarSchedulingSend[]> => {
	const rows = await deps.outbox.sendScheduled(stored.map(({ row }) => row));
	return rows.map((row, index) => sendOf({ part: stored[index].part, row }));
};

/**
 * Saves an event with the messages it owes its guests.
 *
 * All messages are stored first, as not sent, and are queued once the event is
 * saved. So a saved event has the message of every guest, and one that wasn't
 * saved has sent none. They take the place of earlier messages to the same
 * guests that never went out.
 *
 * `isAsRead` tells whether the event is still as it was read. When it isn't,
 * nothing is stored. After `save` failed the messages go only when it is.
 * Otherwise the event may be saved after all, and the same edit again sends them.
 */
export const saveAndSend = <T>(
	deps: CalendarSendsDeps,
	accountConfigId: string,
	sends: Sends,
	save: () => Promise<T>,
	isAsRead: () => Promise<boolean>,
): Promise<{ saved: T; sends: CalendarSchedulingSend[] }> =>
	deps.outbox.inCalendarTurn(accountConfigId, async () => {
		if (!(await isAsRead())) throw new CalendarOvertakenError();
		const messages = await messagesOf(deps, accountConfigId, sends);
		const parts = messages.map(({ part }) => part);
		const overtaken = await overtakenBy(deps, accountConfigId, parts);
		const rows = await deps.outbox.storeScheduled(messages);
		const saved = await save().catch(async (error: unknown) => {
			if (
				error instanceof CalendarOvertakenError ||
				(await isAsRead().catch(() => false))
			) {
				await deps.outbox.dropScheduled(
					accountConfigId,
					rows.map((row) => row.outboxMessageId),
				);
			}
			throw error;
		});
		await deps.outbox.dropScheduled(accountConfigId, overtaken);
		return {
			saved,
			sends: await send(
				deps,
				rows.map((row, index) => ({ row, part: parts[index] })),
			),
		};
	});

/**
 * Queues the stored messages about an event that never went out and are still
 * owed. Of messages that tell a guest the same, only the last one stays.
 */
export const sendUnsent = (
	deps: CalendarSendsDeps,
	accountConfigId: string,
	calendarObjectId: string,
	isOwed: (part: Part) => boolean | Promise<boolean>,
): Promise<CalendarSchedulingSend[]> =>
	deps.outbox.inCalendarTurn(accountConfigId, async () => {
		const owed = new Map<string, EventMail>();
		const overtaken: string[] = [];
		for (const mail of await unsentAbout(
			deps,
			accountConfigId,
			calendarObjectId,
		)) {
			const { part } = mail;
			if (!(await isOwed(part))) continue;
			const subject = await messageSubjectOf(part.icalData);
			const key = `${part.recipient} ${subject}`;
			const earlier = owed.get(key);
			if (earlier) overtaken.push(earlier.row.outboxMessageId);
			owed.set(key, mail);
		}
		await deps.outbox.dropScheduled(accountConfigId, overtaken);
		return send(deps, [...owed.values()]);
	});
