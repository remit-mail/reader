import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	CalendarWrite,
	DeleteCalendarObjectWrite,
	PutCalendarChangeInput,
	PutCalendarObjectWrite,
} from "@remit/data-ports";
import {
	deriveCalendarObjectId,
	deriveRemadeEventName,
} from "@remit/data-ports/id";
import {
	CalendarChangeChoice,
	CalendarChangeKind,
	CalendarChangeState,
} from "@remit/domain-enums";
import { keepMine } from "./compare.js";
import { organizedElsewhere } from "./connected.js";
import { type CalendarResult, calendarFailure } from "./errors.js";
import { parseCalendar, parseEventPart, serializeCalendar } from "./parse.js";
import { mergeEventParts } from "./provider-event.js";
import { deleteCalendarObjectWrite, prepareCalendarObject } from "./put.js";
import { eventPartOf } from "./scope.js";

type OpenChange = Pick<
	CalendarChangeItem,
	"recurrenceId" | "state" | "baseIcalData" | "icalData" | "attempt"
>;

/** The part of the event that a change is about, as the calendar shows it. */
export const shownPartOf = async (
	{ recurrenceId, baseIcalData, icalData, attempt }: OpenChange,
	object: Pick<CalendarObjectItem, "icalData"> | null,
	timezone: string,
): Promise<string> => {
	const shown =
		object && (await eventPartOf(object.icalData, timezone, recurrenceId));
	if (shown?.ok) return shown.value;
	return baseIcalData || icalData || attempt?.icalData || "";
};

/**
 * What the changed part becomes when the person keeps theirs. Null when the
 * calendar already shows all of it, or when the two versions can't be compared.
 */
const onTopOfShown = async (
	change: OpenChange,
	object: Pick<CalendarObjectItem, "icalData"> | null,
	timezone: string,
): Promise<{ theirs: string; mine: string } | null> => {
	const { baseIcalData: before, icalData } = change;
	if (before === "" || !object) return null;
	const theirs = await shownPartOf(change, object, timezone);
	const kept = await keepMine({ before, mine: icalData, theirs }, timezone);
	return kept.ok && kept.value !== null ? { theirs, mine: kept.value } : null;
};

/** The person's version of the changed part, with what only the provider changed. */
export const versionOfPerson = async (
	change: OpenChange,
	object: Pick<CalendarObjectItem, "icalData">,
	timezone: string,
): Promise<string> => {
	if (change.state === CalendarChangeState.Pending) return change.icalData;
	const kept = await onTopOfShown(change, object, timezone);
	return kept?.mine ?? change.icalData;
};

/**
 * The person's version as an event of its own. Somebody else's event becomes a
 * copy for the person alone, so nobody is invited to it in their place.
 */
const asNewEvent = async (
	collection: CalendarCollectionItem,
	icalData: string,
	uid: string,
): Promise<CalendarResult<string>> => {
	const parsed = await parseEventPart(icalData);
	if (!parsed.ok) return parsed;
	const { component, master } = parsed.value;
	if (organizedElsewhere(collection, parsed.value)) {
		master.removeAllProperties("attendee");
		master.removeAllProperties("organizer");
	}
	master.removeAllProperties("recurrence-id");
	master.updatePropertyWithValue("uid", uid);
	return { ok: true, value: serializeCalendar(component) };
};

export interface ConnectedAnswer {
	collection: CalendarCollectionItem;
	/** The event as it was read. */
	object: CalendarObjectItem | null;
	/** The change that waits for the person, as it was read. */
	open: CalendarChangeItem;
	keep: (typeof CalendarChangeChoice)[keyof typeof CalendarChangeChoice];
	changeId: string;
	/** Whether an event with this name is there. */
	isThere: (resourceName: string) => Promise<boolean>;
}

export interface PlannedConnectedAnswer {
	/** Hold only while the calendar, the event and the change are as they were read. */
	writes: CalendarWrite[];
	/** The event that is left. Null when none is. */
	calendarObjectId: string | null;
	/** What goes to the provider, with the event it is about. Null for nothing. */
	sent: {
		change: PutCalendarChangeInput;
		write: PutCalendarObjectWrite | DeleteCalendarObjectWrite;
		/** What the event became that a new one takes the place of. */
		replaced?: PutCalendarObjectWrite | DeleteCalendarObjectWrite;
	} | null;
}

/**
 * The one commit that settles a change that waits for the person, or makes it
 * pending again.
 *
 * What goes out again starts from what the person saw when they chose. The job
 * then compares it once more with what the provider has, and asks again when
 * that changed in the same place. The event shows the person's version in the
 * same commit, so a next edit doesn't start without it.
 *
 * A write whose answer never came stays on the change, and the job settles it
 * first. So it is only dropped where it can't matter any more: when the person
 * takes back a delete that can have landed, or drops a new event that can be at
 * the provider, a change goes out that finds out.
 */
export const planConnectedAnswer = async ({
	collection,
	object,
	open,
	keep,
	changeId,
	isThere,
}: ConnectedAnswer): Promise<CalendarResult<PlannedConnectedAnswer>> => {
	const { accountConfigId, calendarId, timezone } = collection;
	const { calendarObjectId, resourceName, recurrenceId } = open;
	const { baseIcalData, attempt } = open;
	const isMine = keep === CalendarChangeChoice.Mine;
	const isDelete = open.kind === CalendarChangeKind.Delete;
	const isDate = recurrenceId !== "";
	const event = { accountConfigId, calendarId, calendarObjectId };
	const guards: CalendarWrite[] = [
		{ kind: "RequireConnectedCalendar", calendar: collection },
		{
			kind: "RequireEvent",
			accountConfigId,
			calendarObjectId,
			object,
			change: open,
		},
	];
	const drop: CalendarWrite = {
		kind: "DeleteChange",
		accountConfigId,
		calendarObjectId,
	};
	const readInFull: CalendarWrite = {
		kind: "EmptySyncCursor",
		accountConfigId,
		calendarId,
	};
	const left = object && calendarObjectId;

	/** The event with this as the changed part, or without it. */
	const eventWith = async (
		icalData: string,
		state: "Present" | "Cancelled" = "Present",
	): Promise<
		CalendarResult<PutCalendarObjectWrite | DeleteCalendarObjectWrite>
	> => {
		const at = { calendarId: "", eventId: resourceName, recurrenceId };
		const merged = await mergeEventParts(
			object?.icalData ?? null,
			[{ at, state, icalData }],
			timezone,
		);
		if (!merged.ok) return merged;
		if (merged.value.icalData === null) {
			return { ok: true, value: deleteCalendarObjectWrite(event) };
		}
		return prepareCalendarObject(collection, {
			accountConfigId,
			calendarId,
			resourceName,
			icalData: merged.value.icalData,
		});
	};

	const goesOut = async (
		what: Pick<PutCalendarChangeInput, "kind" | "baseIcalData" | "icalData">,
		write: CalendarResult<PutCalendarObjectWrite | DeleteCalendarObjectWrite>,
	): Promise<CalendarResult<PlannedConnectedAnswer>> => {
		if (!write.ok) return write;
		const change: PutCalendarChangeInput = {
			calendarObjectId,
			calendarId,
			resourceName,
			accountConfigId,
			recurrenceId,
			changeId,
			state: CalendarChangeState.Pending,
			reason: "",
			...what,
			...(attempt && { attempt }),
		};
		return {
			ok: true,
			value: {
				writes: [...guards, write.value, { kind: "PutChange", change }],
				calendarObjectId:
					write.value.kind === "PutObject" ? calendarObjectId : null,
				sent: { change, write: write.value },
			},
		};
	};

	const shown = await shownPartOf(open, object, timezone);

	if (isDelete ? isMine : !isMine && baseIcalData === "") {
		const write = await eventWith(shown, "Cancelled");
		if (baseIcalData !== "" || attempt) {
			const base = baseIcalData && shown;
			const what = { kind: CalendarChangeKind.Delete, icalData: "" };
			return goesOut({ ...what, baseIcalData: base }, write);
		}
		if (!write.ok) return write;
		return {
			ok: true,
			value: {
				// The series can be gone too, and only a full read sees that.
				writes: [...guards, write.value, drop, ...(isDate ? [readInFull] : [])],
				calendarObjectId:
					write.value.kind === "PutObject" ? calendarObjectId : null,
				sent: null,
			},
		};
	}

	if (!isMine) {
		const canBeGone = attempt?.icalData === "" || baseIcalData === "";
		if (attempt && canBeGone) {
			const kept = { baseIcalData: baseIcalData && shown, icalData: shown };
			return goesOut(
				{ kind: CalendarChangeKind.Put, ...kept },
				object
					? await prepareCalendarObject(collection, {
							...object,
							accountConfigId,
						})
					: await eventWith(shown),
			);
		}
		return {
			ok: true,
			value: { writes: [...guards, drop], calendarObjectId: left, sent: null },
		};
	}

	// A conflict has no attempt: the job settled that before it asked.
	const isAnswerToBoth = open.state === CalendarChangeState.Conflict;
	if (isAnswerToBoth && baseIcalData === "") {
		const stored = object && (await parseCalendar(object.icalData));
		if (stored && !stored.ok) return stored;
		if (!isDate && stored && stored.value.overrides.length > 0) {
			return calendarFailure(
				"SeriesHasChangedDates",
				"some dates of this series were changed on their own, and Remit can't make those again",
			);
		}
		// The provider never takes the id of a deleted event again.
		const name = deriveRemadeEventName(calendarObjectId, open.icalData);
		const newId = deriveCalendarObjectId(calendarId, name);
		const without = await eventWith(shown, "Cancelled");
		if (!without.ok) return without;
		const gone = [
			...guards,
			without.value,
			drop,
			...(isDate ? [readInFull] : []),
		];
		if (await isThere(name)) {
			// The person answered this before, and the database lost that.
			return {
				ok: true,
				value: { writes: gone, calendarObjectId: newId, sent: null },
			};
		}
		const made = await asNewEvent(
			collection,
			open.icalData,
			`${name}@reader.remit`,
		);
		if (!made.ok) return made;
		const icalData = made.value;
		const write = await prepareCalendarObject(collection, {
			accountConfigId,
			calendarId,
			resourceName: name,
			icalData,
		});
		if (!write.ok) return write;
		const change: PutCalendarChangeInput = {
			calendarObjectId: newId,
			calendarId,
			resourceName: name,
			accountConfigId,
			recurrenceId: "",
			changeId,
			kind: CalendarChangeKind.Put,
			state: CalendarChangeState.Pending,
			baseIcalData: "",
			icalData,
			reason: "",
		};
		return {
			ok: true,
			value: {
				writes: [
					...gone,
					{
						kind: "RequireEvent",
						accountConfigId,
						calendarObjectId: newId,
						object: null,
						change: null,
					},
					write.value,
					{ kind: "PutChange", change },
				],
				calendarObjectId: newId,
				sent: { change, write: write.value, replaced: without.value },
			},
		};
	}
	const kept = isAnswerToBoth
		? await onTopOfShown(open, object, timezone)
		: null;
	const mine = kept?.mine ?? open.icalData;
	return goesOut(
		{
			kind: CalendarChangeKind.Put,
			baseIcalData: kept?.theirs ?? baseIcalData,
			icalData: mine,
		},
		await eventWith(mine),
	);
};
