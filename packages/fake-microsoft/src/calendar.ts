import { randomBytes } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { occurrenceOf } from "./client.js";
import { GraphError, notCovered } from "./errors.js";
import { datesOf } from "./recurrence.js";
import type {
	Attendee,
	CalendarFacts,
	EventFacts,
	EventFields,
	EventTime,
	GuestMessage,
	MicrosoftEvent,
} from "./types.js";
import { addDays, daysBetween, instantAt, inUtc } from "./zones.js";

/** Everything a write of an app can set. Another field gets a 501. */
const WRITABLE: (keyof EventFields)[] = [
	"subject",
	"body",
	"location",
	"showAs",
	"sensitivity",
	"isAllDay",
	"start",
	"end",
	"recurrence",
	"attendees",
	"responseRequested",
	"singleValueExtendedProperties",
];
const ONLY_IN_A_NEW_EVENT = ["transactionId"];

const OF_ONE_COPY = ["showAs", "sensitivity", "singleValueExtendedProperties"];

/** One event of its own: a single one, or a series with the dates that differ. */
interface Item {
	id: string;
	created: number;
	modified: number;
	version: number;
	fields: EventFacts;
	/** By the day that they are on in the series. */
	changed: Map<string, EventFacts>;
	cancelled: Set<string>;
}

/** An event, or one date of a series when it has a `date`. */
interface Found {
	item: Item;
	date?: string;
}

export interface World {
	now(): number;
	readonly messages: GuestMessage[];
	readonly shows: { declined: boolean; wholeDaysInTheirZone: boolean };
	/** Runs after every change in a calendar. */
	changed(change: { eventId: string; changeType: ChangeType }): void;
}

export type ChangeType = "created" | "updated" | "deleted";

const invalid = (message: string, code = "ErrorInvalidRequest") =>
	new GraphError(400, code, message);

const newId = () => `AAMkAG${randomBytes(72).toString("base64url")}=`;

const textOf = ({ contentType, content }: NonNullable<EventFields["body"]>) =>
	(contentType === "html" ? content.replace(/<[^>]*>/g, "") : content).replace(
		/\r?\n/g,
		"\r\n",
	);

const htmlOf = (text: string) =>
	`<html><head></head><body><div>${text}</div></body></html>`;

const sameAddress = (one = "", other = "") =>
	one.toLowerCase() === other.toLowerCase();

const addressOf = (guest?: Pick<Attendee, "emailAddress">) =>
	guest?.emailAddress.address ?? "";

export class Calendar {
	readonly id: string;
	readonly #items = new Map<string, Item>();
	#version = 0;

	constructor(
		readonly facts: CalendarFacts & { owner: string },
		readonly isDefault: boolean,
		readonly world: World,
	) {
		this.id = facts.id ?? newId();
	}

	resource() {
		const { name, owner, canEdit = true, hexColor = "" } = this.facts;
		return {
			id: this.id,
			name,
			color: "auto",
			hexColor,
			isDefaultCalendar: this.isDefault,
			canEdit,
			owner: { name: owner, address: owner },
		};
	}

	/** Single events and series, the oldest first, without the dates of a series. */
	list(): MicrosoftEvent[] {
		return [...this.#items.values()].map((item) => this.#shown({ item }));
	}

	get(eventId: string): MicrosoftEvent {
		return this.#shown(this.#find(eventId));
	}

	/** A series with the dates that differ from it, which only this gives. */
	whole(eventId: string): MicrosoftEvent {
		const found = this.#find(eventId);
		const event = this.#shown(found);
		if (event.type !== "seriesMaster") return event;
		const { item } = found;
		return {
			...event,
			cancelledOccurrences: [...item.cancelled].map((date) =>
				this.#occurrenceId(item, date),
			),
			exceptionOccurrences: [...item.changed.keys()].map((date) =>
				this.#shown({ item, date }),
			),
		};
	}

	/** The dates of a series that start in a time, also those that moved into it. */
	instances(eventId: string, from: number, until: number): MicrosoftEvent[] {
		const { item } = this.#find(eventId);
		const { recurrence } = item.fields;
		if (!recurrence) return [];
		const found: MicrosoftEvent[] = [];
		for (const date of datesOf(recurrence)) {
			// A date can move, but not past the ones next to it.
			if (Date.parse(date) > until + 366 * 86_400_000) break;
			if (item.cancelled.has(date)) continue;
			const event = this.#shown({ item, date });
			const start = Date.parse(`${event.start?.dateTime}Z`);
			if (start >= from && start < until) found.push(event);
		}
		return found;
	}

	/** An event that somebody made in Outlook, or was invited to. */
	add(fields: EventFacts): MicrosoftEvent {
		const now = this.#later();
		const item: Item = {
			id: newId(),
			created: now,
			modified: now,
			version: ++this.#version,
			fields: {},
			changed: new Map(),
			cancelled: new Set(),
		};
		item.fields = this.#checked({
			subject: "",
			body: { contentType: "text", content: "" },
			location: { displayName: "" },
			showAs: "busy",
			sensitivity: "normal",
			isAllDay: false,
			attendees: [],
			responseRequested: true,
			isCancelled: false,
			isOnlineMeeting: false,
			iCalUId: `040000008200E00074C5B7101A82E008${randomBytes(16).toString("hex").toUpperCase()}`,
			...fields,
		});
		this.#items.set(item.id, item);
		this.world.changed({ eventId: item.id, changeType: "created" });
		return this.#shown({ item });
	}

	create(body: EventFields): MicrosoftEvent {
		this.#refuseReader();
		this.#refuseUnknown(body, [...WRITABLE, ...ONLY_IN_A_NEW_EVENT]);
		const { transactionId } = body;
		const isKnown = [...this.#items.values()].some(
			({ fields }) =>
				transactionId !== undefined && fields.transactionId === transactionId,
		);
		if (isKnown) throw notCovered("second event with a transactionId");
		const event = this.add(body);
		this.#tellGuests(undefined, event);
		return event;
	}

	/** A change in Outlook. A write of an app also mails the guests. */
	change(
		eventId: string,
		patch: EventFacts,
		{ byApp = false } = {},
	): MicrosoftEvent {
		if (byApp) {
			this.#refuseReader();
			this.#refuseUnknown(patch, WRITABLE);
		}
		const found = this.#find(eventId);
		const before = this.#shown(found);
		const { item, date } = found;
		if (date !== undefined) this.#changeDate(item, date, patch);
		else {
			const next = this.#checked({ ...item.fields, ...patch });
			const hasMoved = (["start", "recurrence"] as const).some(
				(name) => !same(item.fields[name], next[name]),
			);
			if (hasMoved) {
				item.changed.clear();
				item.cancelled.clear();
			}
			item.fields = next;
		}
		this.#touch(item);
		const after = this.#shown(found);
		if (byApp && after.isOrganizer) this.#tellGuests(before, after);
		this.world.changed({ eventId, changeType: "updated" });
		return after;
	}

	/** Deletes an event, with all its dates when it is a series, or one date. */
	delete(eventId: string, { byApp = false } = {}): void {
		if (byApp) this.#refuseReader();
		const found = this.#find(eventId);
		const before = this.#shown(found);
		const { item, date } = found;
		if (date === undefined) this.#items.delete(item.id);
		else {
			item.changed.delete(date);
			item.cancelled.add(date);
			this.#touch(item);
		}
		if (byApp && before.isOrganizer) this.#tellGuests(before, undefined);
		this.world.changed({ eventId, changeType: "deleted" });
	}

	/** Accepts, accepts maybe or declines, for a series or for one date of it. */
	answer(
		eventId: string,
		response: string,
		{ sendResponse = true }: { sendResponse?: boolean },
	): void {
		this.#refuseReader();
		const found = this.#find(eventId);
		const event = this.#shown(found);
		if (event.isOrganizer) {
			throw invalid(
				"Your request can't be completed. You can't respond to this meeting because you're the meeting organizer.",
			);
		}
		if (sendResponse && !event.responseRequested) {
			throw invalid(
				"Your request can't be completed. The meeting organizer hasn't requested a response.",
			);
		}
		if (sendResponse) {
			const to = addressOf(event.organizer);
			this.world.messages.push({ to, kind: "Answer", eventId });
		}
		if (response === "declined" && !this.world.shows.declined) {
			this.delete(eventId);
			return;
		}
		this.change(eventId, {
			responseStatus: { response },
			showAs: response === "tentativelyAccepted" ? "tentative" : "busy",
		});
	}

	/** The time of a change. No two are the same, so the last one is always known. */
	#later(): number {
		const last = Math.max(
			0,
			...[...this.#items.values()].map(({ modified }) => modified),
		);
		return Math.max(this.world.now(), last + 1);
	}

	#touch(item: Item) {
		item.modified = this.#later();
		item.version = ++this.#version;
	}

	#refuseReader() {
		if (this.facts.canEdit === false) {
			throw new GraphError(
				403,
				"ErrorAccessDenied",
				"Access is denied. Check credentials and try again.",
			);
		}
	}

	#refuseUnknown(body: object, known: readonly string[]) {
		const unknown = Object.keys(body).find((name) => !known.includes(name));
		if (unknown) throw notCovered(`${unknown} in a write`);
	}

	#find(eventId: string): Found {
		const item = this.#items.get(eventId);
		if (item) return { item };
		for (const series of this.#items.values()) {
			const date = eventId.slice(-10);
			if (eventId !== occurrenceOf(series.id, date)) continue;
			if (this.#isDateOf(series, date)) return { item: series, date };
		}
		throw new GraphError(
			404,
			"ErrorItemNotFound",
			"The specified object was not found in the store.",
		);
	}

	#isDateOf({ fields, cancelled }: Item, asked: string): boolean {
		if (!fields.recurrence || cancelled.has(asked)) return false;
		for (const date of datesOf(fields.recurrence)) {
			if (date >= asked) return date === asked;
		}
		return false;
	}

	/** https://learn.microsoft.com/en-us/graph/api/event-get#example-4 */
	#occurrenceId({ id }: Item, date: string) {
		return `OID.${id}.${date}`;
	}

	/** Refuses what Microsoft refuses, and keeps the text of a description. */
	#checked(fields: EventFacts): EventFacts {
		const { start, end, isAllDay, recurrence, body, attendees = [] } = fields;
		if (!start || !end) throw invalid("Missing start or end.");
		const [from, to] = [start, end].map(({ dateTime, timeZone }) =>
			instantAt(dateTime, timeZone),
		) as [number, number];
		if (to < from) {
			throw invalid(
				"The specified end date occurs before the start date.",
				"ErrorCalendarEndDateIsEarlierThanStartDate",
			);
		}
		if (isAllDay) {
			const isMidnight = ({ dateTime }: EventTime) =>
				/T00:00(:00(\.0+)?)?$/.test(dateTime);
			if (
				!isMidnight(start) ||
				!isMidnight(end) ||
				start.timeZone !== end.timeZone ||
				to === from
			) {
				throw invalid(
					"The Event.Start property for an all-day event needs to be set to midnight.",
				);
			}
		}
		if (recurrence) {
			if (recurrence.range.startDate !== start.dateTime.slice(0, 10)) {
				throw invalid(
					"The recurrence start date must match the start of the event.",
					"ErrorPropertyValidationFailure",
				);
			}
			if (datesOf(recurrence).next().done) {
				throw invalid(
					"The recurrence pattern has no occurrences.",
					"ErrorRecurrenceHasNoOccurrence",
				);
			}
		}
		if (attendees.some((guest) => !addressOf(guest).includes("@"))) {
			throw invalid("At least one recipient isn't valid.");
		}
		return {
			...fields,
			body: body && { contentType: "text", content: textOf(body) },
			attendees: attendees.map((guest) => ({
				type: "required",
				status: { response: "none", time: "0001-01-01T00:00:00Z" },
				...guest,
			})),
		};
	}

	/** https://learn.microsoft.com/en-us/graph/api/event-update#response */
	#changeDate(item: Item, date: string, patch: EventFacts) {
		if (patch.recurrence) throw invalid("An occurrence can't recur.");
		const now = this.#fieldsOf({ item, date });
		const checked = this.#checked({ ...now, ...patch });
		const { recurrence } = item.fields;
		const day = checked.start?.dateTime.slice(0, 10) ?? "";
		if (patch.start && recurrence) {
			let previous = "";
			let next = "";
			for (const other of datesOf(recurrence)) {
				if (other < date) previous = other;
				if (other > date) {
					next = other;
					break;
				}
			}
			if (day <= previous || (next !== "" && day >= next)) {
				throw invalid(
					"Modified occurrence is crossing or overlapping adjacent occurrence.",
					"ErrorOccurrenceCrossingBoundary",
				);
			}
		}
		item.changed.set(date, {
			...item.changed.get(date),
			...patch,
			...(patch.body && { body: checked.body }),
			...(patch.attendees && { attendees: checked.attendees }),
		});
	}

	/** The fields of an event, and for a date those of its series on that day. */
	#fieldsOf({ item, date }: Found): EventFacts {
		if (date === undefined) return item.fields;
		const { recurrence: _, start, end, ...shared } = item.fields;
		if (!start || !end) throw new Error("an event without a time");
		const first = start.dateTime.slice(0, 10);
		const on = (time: EventTime): EventTime => ({
			...time,
			dateTime: `${addDays(time.dateTime.slice(0, 10), daysBetween(first, date))}${time.dateTime.slice(10)}`,
		});
		return {
			...shared,
			start: on(start),
			end: on(end),
			...item.changed.get(date),
		};
	}

	#timeOf({ dateTime, timeZone }: EventTime, isAllDay = false): EventTime {
		const isInUtc = isAllDay && !this.world.shows.wholeDaysInTheirZone;
		return inUtc(instantAt(dateTime, isInUtc ? "UTC" : timeZone));
	}

	#shown(found: Found): MicrosoftEvent {
		const { item, date } = found;
		const fields = this.#fieldsOf(found);
		const { start, end, isAllDay, body } = fields;
		if (!start || !end) throw new Error("an event without a time");
		const { owner } = this.facts;
		const organizer = fields.organizer ?? {
			emailAddress: { address: owner, name: owner },
		};
		const isOrganizer = sameAddress(addressOf(organizer), owner);
		const own = fields.attendees?.find((guest) =>
			sameAddress(addressOf(guest), owner),
		);
		const answer = own?.status?.response ?? "none";
		const ofSeries = item.fields.start;
		return {
			responseStatus: {
				response: isOrganizer
					? "organizer"
					: // https://learn.microsoft.com/en-us/graph/api/resources/responsestatus
						answer === "none"
						? "notResponded"
						: answer,
			},
			...fields,
			body: body && { contentType: "html", content: htmlOf(body.content) },
			start: this.#timeOf(start, isAllDay),
			end: this.#timeOf(end, isAllDay),
			originalStartTimeZone: start.timeZone,
			originalEndTimeZone: end.timeZone,
			organizer,
			isOrganizer,
			id: date === undefined ? item.id : occurrenceOf(item.id, date),
			changeKey: Buffer.from(`v${item.version}`).toString("base64"),
			createdDateTime: new Date(item.created).toISOString(),
			lastModifiedDateTime: new Date(item.modified).toISOString(),
			type: fields.recurrence ? "seriesMaster" : "singleInstance",
			...(date !== undefined &&
				ofSeries && {
					type: item.changed.has(date) ? "exception" : "occurrence",
					seriesMasterId: item.id,
					occurrenceId: this.#occurrenceId(item, date),
					iCalUId: `${item.fields.iCalUId}${date.replaceAll("-", "")}`,
					transactionId: undefined,
					originalStart: `${this.#timeOf(
						{
							...ofSeries,
							dateTime: `${date}${ofSeries.dateTime.slice(10)}`,
						},
						item.fields.isAllDay,
					).dateTime.slice(0, 19)}Z`,
				}),
		};
	}

	/**
	 * An update of only the guests goes to those who changed, and every other one to
	 * all: https://learn.microsoft.com/en-us/graph/api/event-update
	 */
	#tellGuests(before?: MicrosoftEvent, after?: MicrosoftEvent) {
		const eventId = (after ?? before)?.id ?? "";
		const guestsOf = (event?: MicrosoftEvent) =>
			(event?.attendees ?? []).map(addressOf);
		const sharedOf = ({ attendees: _, ...event }: MicrosoftEvent) =>
			WRITABLE.filter((name) => !OF_ONE_COPY.includes(name)).map(
				(name) => (event as EventFields)[name],
			);
		const isChanged =
			before && after && !same(sharedOf(before), sharedOf(after));
		const had = guestsOf(before);
		const has = guestsOf(after);
		const tell = (to: string, kind: GuestMessage["kind"]) =>
			this.world.messages.push({ to, kind, eventId });
		for (const guest of had) {
			if (!has.includes(guest)) tell(guest, "Cancellation");
		}
		for (const guest of has) {
			if (!had.includes(guest)) tell(guest, "Invitation");
			else if (isChanged) tell(guest, "Update");
		}
	}
}
