import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	CalendarWrite,
	DeleteCalendarObjectWrite,
	PutCalendarChangeWrite,
	PutCalendarObjectWrite,
} from "@remit/data-ports";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import { CalendarChangeKind, CalendarChangeState } from "@remit/domain-enums";
import { type CalendarResult, calendarFailure } from "./errors.js";
import { deleteCalendarObjectWrite, prepareCalendarObject } from "./put.js";
import { eventPartOf } from "./scope.js";

/** An event with its open change, as they were read. */
export interface StoredEvent {
	object: CalendarObjectItem | null;
	change: CalendarChangeItem | null;
}

const pendingOf = ({ change }: StoredEvent): CalendarChangeItem | null =>
	change?.state === CalendarChangeState.Pending ? change : null;

/** Stores an open change with another state of it. */
export const putChange = ({
	accountId: _,
	createdAt: __,
	updatedAt: ___,
	...change
}: CalendarChangeItem): PutCalendarChangeWrite => ({
	kind: "PutChange",
	change,
});

/**
 * An event as its provider has it, null when it doesn't. While a change is on its
 * way that is the version in the change, and otherwise it is the event itself.
 */
export const atProvider = (stored: StoredEvent): string | null => {
	const pending = pendingOf(stored);
	return pending ? pending.icalData || null : (stored.object?.icalData ?? null);
};

/** The event with this text, or without it for null. */
export const eventWrite = async (
	calendar: CalendarCollectionItem,
	resourceName: string,
	icalData: string | null,
): Promise<
	CalendarResult<PutCalendarObjectWrite | DeleteCalendarObjectWrite>
> => {
	const { accountConfigId, calendarId } = calendar;
	const event = { accountConfigId, calendarId, resourceName };
	if (icalData !== null) {
		return prepareCalendarObject(calendar, { ...event, icalData });
	}
	const calendarObjectId = deriveCalendarObjectId(calendarId, resourceName);
	const value = deleteCalendarObjectWrite({ ...event, calendarObjectId });
	return { ok: true, value };
};

/** Stores a newer version of the provider, and leaves a change that is on its way. */
export const putAtProvider = async (
	calendar: CalendarCollectionItem,
	resourceName: string,
	stored: StoredEvent,
	icalData: string | null,
): Promise<CalendarResult<CalendarWrite>> => {
	const pending = pendingOf(stored);
	// Also for a pending change, so a text that can't be stored is known here.
	const write = await eventWrite(calendar, resourceName, icalData);
	if (!write.ok || !pending) return write;
	const value = putChange({ ...pending, icalData: icalData ?? "" });
	return { ok: true, value };
};

export interface ConnectedEdit extends StoredEvent {
	collection: CalendarCollectionItem;
	/** What the edit starts from, when that isn't the text of the event. */
	startsFrom?: string | undefined;
	write: PutCalendarObjectWrite | DeleteCalendarObjectWrite;
	kind: CalendarChangeItem["kind"];
	/** The date the edit is for. Empty for a single event or a whole series. */
	recurrenceId: string;
	changeId: string;
}

/**
 * The one commit that stores an edit in a connected calendar together with the
 * change the provider still has to get. It holds only while the calendar, the
 * event and its change are as they were read. `isSent` is false when the
 * provider has nothing of the event, so there is nothing to send.
 *
 * One event has one change. A second edit of the same part goes into a pending
 * one, and starts from the same point. An edit of another part is refused until
 * that one is done. Every edit takes the place of a change that was put back.
 */
export const planConnectedEdit = async ({
	collection,
	startsFrom,
	write,
	kind,
	recurrenceId,
	changeId,
	...stored
}: ConnectedEdit): Promise<
	CalendarResult<{ writes: CalendarWrite[]; isSent: boolean }>
> => {
	const { accountConfigId, calendarId } = collection;
	const { object, change: open } = stored;
	const written = write.kind === "PutObject" ? write.object : object;
	if (!written) throw new Error("only an event that is there can be deleted");
	const { resourceName } = written;
	const calendarObjectId = deriveCalendarObjectId(calendarId, resourceName);
	const pending = pendingOf(stored);
	const samePart = pending?.recurrenceId === recurrenceId;
	if (pending && write.kind === "PutObject" && !samePart) {
		return calendarFailure(
			"ChangeOpen",
			"Another change of this event comes first.",
		);
	}
	const base = atProvider(stored) ?? "";
	const from = startsFrom ?? base;
	const was =
		pending && samePart
			? { ok: true as const, value: pending.baseIcalData }
			: from === ""
				? { ok: true as const, value: "" }
				: await eventPartOf(from, collection.timezone, recurrenceId);
	if (!was.ok) return was;
	const { attempt } = pending ?? {};
	const isSent = kind === CalendarChangeKind.Put || base !== "" || !!attempt;
	const event = { accountConfigId, calendarObjectId };
	return {
		ok: true,
		value: {
			isSent,
			writes: [
				{ kind: "RequireConnectedCalendar", calendar: collection },
				{ kind: "RequireEvent", ...event, object, change: open },
				write,
				isSent
					? {
							kind: "PutChange",
							change: {
								...event,
								calendarId,
								resourceName,
								recurrenceId,
								changeId,
								kind,
								state: CalendarChangeState.Pending,
								baseIcalData: was.value,
								icalData: base,
								reason: "",
								...(attempt && { attempt }),
							},
						}
					: { kind: "DeleteChange", ...event },
			],
		},
	};
};
