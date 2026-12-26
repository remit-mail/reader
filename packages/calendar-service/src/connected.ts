import type {
	AccountItem,
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	CalendarWrite,
	DeleteCalendarObjectWrite,
	PutCalendarChangeInput,
	PutCalendarObjectWrite,
} from "@remit/data-ports";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import {
	AccountService,
	CalendarChangeKind,
	CalendarChangeState,
	CalendarSource,
} from "@remit/domain-enums";
import { type CalendarResult, calendarFailure } from "./errors.js";
import { type ParsedCalendar, parseEventPart } from "./parse.js";
import { calendarAddressOf, organizerOf } from "./participation.js";
import { projectCalendar } from "./project.js";
import { deleteCalendarObjectWrite, prepareCalendarObject } from "./put.js";
import { eventPartOf } from "./scope.js";
import { isWaitingInvitation } from "./waiting-invitation.js";

export const isConnected = ({
	source,
}: Pick<CalendarCollectionItem, "source">): boolean =>
	source === CalendarSource.Connected;

/**
 * The addresses that are the reader in a calendar. At a provider the calendar
 * itself organizes an event and answers an invitation, so in a connected one it
 * is the calendar's own address, whatever other accounts the person has.
 */
export const selfIn = (
	collection: Pick<CalendarCollectionItem, "source" | "remoteCalendarId">,
	self: ReadonlySet<string>,
): ReadonlySet<string> =>
	isConnected(collection)
		? new Set([calendarAddressOf(collection.remoteCalendarId)])
		: self;

/**
 * Whether an event sits in a connected calendar that isn't its organizer. Such
 * an event takes the person's answer, and a delete of one date or of the whole
 * event, and no other edit. One without an organizer is the calendar's own.
 */
export const organizedElsewhere = (
	collection: Pick<CalendarCollectionItem, "source" | "remoteCalendarId">,
	{ master }: Pick<ParsedCalendar, "master">,
): boolean => {
	if (!isConnected(collection)) return false;
	const organizer = organizerOf(master);
	return (
		organizer !== "" &&
		organizer !== calendarAddressOf(collection.remoteCalendarId)
	);
};

/**
 * A connected calendar in the place of the account that organizes its events
 * and answers for the person. It can always send: the provider does that.
 */
export const calendarAsAccount = ({
	accountId,
	remoteCalendarId,
}: Pick<CalendarCollectionItem, "accountId" | "remoteCalendarId">): Pick<
	AccountItem,
	"accountId" | "email" | "syncedServices"
> => ({
	accountId,
	email: remoteCalendarId,
	syncedServices: [AccountService.Mail],
});

/**
 * The title and the start of what a change is about. Both are empty for an event
 * that only remit had and that is deleted again.
 */
export const describeChange = async (
	{ changeId, kind, baseIcalData, icalData }: CalendarChangeItem,
	timezone: string,
): Promise<{ summary: string; start: string }> => {
	const part = kind === CalendarChangeKind.Delete ? baseIcalData : icalData;
	if (part === "") return { summary: "", start: "" };
	const parsed = await parseEventPart(part);
	const read = parsed.ok ? projectCalendar(parsed.value, timezone) : parsed;
	if (!read.ok) {
		throw new Error(
			`stored change ${changeId} no longer parses: ${read.error.message}`,
		);
	}
	return { summary: read.value.summary, start: read.value.dtStart };
};

export interface ConnectedEdit {
	collection: CalendarCollectionItem;
	/** The event as it was read. Null for a new one. */
	object: CalendarObjectItem | null;
	/** What the edit starts from, when that isn't the text of `object`. */
	startsFrom?: string | undefined;
	/** The open change of the event as it was read. */
	open: CalendarChangeItem | null;
	write: PutCalendarObjectWrite | DeleteCalendarObjectWrite;
	kind: CalendarChangeItem["kind"];
	/** The date the edit is for. Empty for a single event or a whole series. */
	recurrenceId: string;
	changeId: string;
}

export interface PlannedConnectedEdit {
	writes: CalendarWrite[];
	/** Null when the provider has nothing of the event, so there is nothing to send. */
	change: PutCalendarChangeInput | null;
}

/**
 * The one commit that stores an edit in a connected calendar together with the
 * change the provider still has to get. It holds only while the calendar, the
 * event and its open change are as they were read.
 *
 * One event has one open change. A second edit of the same part goes into it,
 * from the same starting point and with a write that is on its way. An edit of
 * another part waits for it, and so does every edit while the change waits for
 * the person. Only the delete of the whole event takes its place at once, and an
 * answer to an invitation that Remit still looks for: nothing of that one left.
 */
export const planConnectedEdit = async ({
	collection,
	object,
	startsFrom,
	open,
	write,
	kind,
	recurrenceId,
	changeId,
}: ConnectedEdit): Promise<CalendarResult<PlannedConnectedEdit>> => {
	const { accountConfigId, calendarId } = collection;
	const written = write.kind === "PutObject" ? write.object : object;
	if (!written) throw new Error("only an event that is there can be deleted");
	const { resourceName } = written;
	const calendarObjectId = deriveCalendarObjectId(calendarId, resourceName);
	const samePart = open?.recurrenceId === recurrenceId;
	const isPending = open?.state === CalendarChangeState.Pending;
	const isReplaceable = isPending || isWaitingInvitation(resourceName);
	if (open && write.kind === "PutObject" && !(samePart && isReplaceable)) {
		return calendarFailure(
			"ChangeOpen",
			"Another change of this event comes first.",
		);
	}

	const partOf = (icalData: string) =>
		eventPartOf(icalData, collection.timezone, recurrenceId);
	const seen = object
		? await partOf(startsFrom ?? object.icalData)
		: { ok: true as const, value: "" };
	if (!seen.ok) return seen;
	// A change that waits for the person shows the provider's version, so that is
	// what they saw. Unless the provider has none: then it stays a new event.
	const startsAt =
		open && samePart && (isPending || open.baseIcalData === "")
			? open.baseIcalData
			: seen.value;
	const left =
		kind === CalendarChangeKind.Put && write.kind === "PutObject"
			? await partOf(write.object.icalData)
			: { ok: true as const, value: "" };
	if (!left.ok) return left;

	const attempt = samePart ? open?.attempt : undefined;
	const change: PutCalendarChangeInput = {
		calendarObjectId,
		calendarId,
		resourceName,
		accountConfigId,
		recurrenceId,
		changeId,
		kind,
		state: CalendarChangeState.Pending,
		baseIcalData: startsAt,
		icalData: left.value,
		reason: "",
		...(attempt && { attempt }),
	};
	const isNowhere =
		kind === CalendarChangeKind.Delete && startsAt === "" && !attempt;
	return {
		ok: true,
		value: {
			change: isNowhere ? null : change,
			writes: [
				{ kind: "RequireConnectedCalendar", calendar: collection },
				{
					kind: "RequireEvent",
					accountConfigId,
					calendarObjectId,
					object,
					change: open,
				},
				write,
				isNowhere
					? { kind: "DeleteChange", accountConfigId, calendarObjectId }
					: { kind: "PutChange", change },
			],
		},
	};
};

export interface ConnectedUndo {
	collection: CalendarCollectionItem;
	/** The event and its open change as they were before the edit. */
	object: CalendarObjectItem | null;
	open: CalendarChangeItem | null;
	/** What the edit stored: the event and its change. */
	write: PutCalendarObjectWrite | DeleteCalendarObjectWrite;
	change: PutCalendarChangeInput;
	/** The event that a new one took the place of, and its change, as they were before. */
	replaced?: {
		object: CalendarObjectItem | null;
		open: CalendarChangeItem;
		/** What that event became. */
		write: PutCalendarObjectWrite | DeleteCalendarObjectWrite;
	};
	/** The open change as it is now. */
	stored: CalendarChangeItem | null;
}

/** An event with the bytes it had before, or without it when it wasn't there. */
const restoreEvent = async (
	collection: CalendarCollectionItem,
	object: CalendarObjectItem | null,
	calendarObjectId: string,
): Promise<PutCalendarObjectWrite | DeleteCalendarObjectWrite> => {
	const { accountConfigId, calendarId } = collection;
	if (!object) {
		return deleteCalendarObjectWrite({
			accountConfigId,
			calendarId,
			calendarObjectId,
		});
	}
	const restored = await prepareCalendarObject(collection, {
		...object,
		accountConfigId,
	});
	if (restored.ok) return restored.value;
	throw new Error(
		`an event that was stored is refused: ${restored.error.code}`,
	);
};

/**
 * The one commit that takes an edit back whose job couldn't be queued. The event
 * gets its old bytes, and so its old etag, which makes the same request valid
 * again. Null when the change is no longer the one that the edit stored.
 */
export const planConnectedUndo = async ({
	collection,
	object,
	open,
	write,
	change,
	replaced,
	stored,
}: ConnectedUndo): Promise<CalendarWrite[] | null> => {
	const isUntouched =
		stored?.changeId === change.changeId &&
		stored.state === change.state &&
		stored.attempt?.writeId === change.attempt?.writeId &&
		stored.attempt?.sentAgain === change.attempt?.sentAgain;
	if (!isUntouched) return null;
	const { accountConfigId, calendarObjectId } = change;
	/** Puts an event and its change back, while they are as the edit left them. */
	const putBack = async (
		id: string,
		was: Pick<ConnectedUndo, "object" | "open">,
		left: Pick<ConnectedUndo, "write" | "stored">,
	): Promise<CalendarWrite[]> => [
		{
			kind: "RequireEvent",
			accountConfigId,
			calendarObjectId: id,
			object: left.write.kind === "PutObject" ? left.write.object : null,
			change: left.stored,
		},
		await restoreEvent(collection, was.object, id),
		was.open
			? { kind: "PutChange", change: was.open }
			: { kind: "DeleteChange", accountConfigId, calendarObjectId: id },
	];
	return [
		{ kind: "RequireConnectedCalendar", calendar: collection },
		...(await putBack(calendarObjectId, { object, open }, { write, stored })),
		...(replaced
			? await putBack(replaced.open.calendarObjectId, replaced, {
					write: replaced.write,
					stored: null,
				})
			: []),
	];
};
