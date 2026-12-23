import { randomUUID } from "node:crypto";
import { ApiError, notCovered } from "./errors.js";
import {
	checked,
	isLive,
	patched,
	refuseGuestSettings,
	same,
	sharedPart,
	writable,
} from "./fields.js";
import { datesOf } from "./recurrence.js";
import { millisOf, shift, stampOf } from "./time.js";
import type {
	Attendee,
	CalendarEntry,
	EventFields,
	EventTime,
	GoogleEvent,
	GuestMessage,
} from "./types.js";

/** One event with a version of its own: a single event, a series, or a date that differs from its series. */
interface Part {
	id: string;
	/** Its place in every list. */
	order: number;
	/** The calendar's change that last touched it, which is also its version. */
	change: number;
	created: number;
	updated: number;
	hidden: boolean;
	/** For a date of a series here only what differs from it. A null takes a field out. */
	fields: EventFields;
	date?: { series: Part; original: EventTime };
}

interface PageOf {
	calendar: string;
	/** Older cursors than this no longer count. */
	epoch: number;
	parameters: string;
	/** The change a cursor was handed out at. Absent on a full read. */
	since?: number;
}

interface PageToken extends PageOf {
	until: number;
	after: number;
}

const EVENT_ID = /^[a-v0-9]{5,1024}$/;
const DATE_ID = /^(.+)_(\d{8}(?:T\d{6}Z)?)$/;
const NOT_WITH_CURSOR = [
	"iCalUID",
	"orderBy",
	"privateExtendedProperty",
	"q",
	"sharedExtendedProperty",
	"timeMin",
	"timeMax",
	"updatedMin",
];
const PAGE_DEFAULT = 250;
const PAGE_LIMIT = 2500;

const seal = (token: object) =>
	Buffer.from(JSON.stringify(token)).toString("base64url");

const unseal = <T extends PageOf>(token: string, name: string): T => {
	try {
		return JSON.parse(Buffer.from(token, "base64url").toString());
	} catch {
		throw new ApiError(
			400,
			"invalid",
			`Invalid ${name} value.`,
			"global",
			name,
		);
	}
};

const withoutNulls = (fields: object): EventFields =>
	Object.fromEntries(
		Object.entries(fields).filter(([, value]) => (value ?? null) !== null),
	);

const notFound = () => new ApiError(404, "notFound", "Not Found");

const only = (query: URLSearchParams, covered: string[]) => {
	for (const name of query.keys()) {
		if (!covered.includes(name)) throw notCovered(`parameter ${name} here`);
	}
};

export const pageSize = (
	query: URLSearchParams,
	byDefault: number,
	limit: number,
) => {
	const asked = Number(query.get("maxResults") ?? byDefault);
	if (!(asked >= 1)) throw new ApiError(400, "invalid", "Invalid maxResults.");
	return Math.min(asked, limit);
};

export class Calendar {
	readonly entry: CalendarEntry & { timeZone: string };
	readonly resourceId = randomUUID();
	readonly #parts = new Map<string, Part>();
	#change = 0;
	#epoch = 0;
	#order = 0;

	constructor(
		entry: CalendarEntry,
		readonly world: {
			now: () => number;
			isAtGoogle: (email: string) => boolean;
			messages: GuestMessage[];
			/** Runs after every change that people can see. */
			changed: (calendar: Calendar) => void;
		},
	) {
		this.entry = {
			summary: entry.id,
			timeZone: "UTC",
			accessRole: "owner",
			...entry,
		};
	}

	expireCursors() {
		this.#epoch += 1;
	}

	get(eventId: string, query: URLSearchParams): GoogleEvent {
		only(query, []);
		return this.#shown(this.#find(eventId));
	}

	/** An event that somebody made at Google, or was invited to there. */
	add(
		{ id, ...event }: EventFields & { id?: string },
		hidden = false,
	): GoogleEvent {
		const { recurringEventId, originalStartTime } = event;
		const eventId =
			id ??
			(recurringEventId && originalStartTime
				? `${recurringEventId}_${stampOf(originalStartTime)}`
				: this.#newId());
		return this.#create(eventId, event, hidden);
	}

	insert(body: EventFields & { id?: string }, query: URLSearchParams) {
		only(query, [
			"sendUpdates",
			"supportsAttachments",
			"conferenceDataVersion",
		]);
		this.#refuseReader();
		const id = body.id ?? this.#newId();
		if (!EVENT_ID.test(id)) {
			throw new ApiError(400, "invalid", "Invalid resource id value.");
		}
		if (this.#parts.has(id)) {
			throw new ApiError(
				409,
				"duplicate",
				"The requested identifier already exists.",
			);
		}
		const event = this.#create(id, this.#covered(writable(body), {}, query));
		this.#tell(query, undefined, event);
		return event;
	}

	patch(eventId: string, body: object, write?: Write): GoogleEvent {
		return this.#save(eventId, write, (current) =>
			patched(current, writable(body)),
		);
	}

	update(eventId: string, body: object, write: Write): GoogleEvent {
		return this.#save(eventId, write, ({ iCalUID, sequence, eventType }) => ({
			iCalUID,
			sequence,
			eventType,
			status: "confirmed",
			...writable(body),
		}));
	}

	delete(eventId: string, write?: Write) {
		const part = this.#find(eventId);
		if (write) {
			only(write.query, ["sendUpdates"]);
			this.#guard(part, write);
		}
		const before = this.#shown(part);
		if (!isLive(before)) {
			throw new ApiError(410, "deleted", "Resource has been deleted");
		}
		this.#store(part, { ...this.#fieldsOf(part), status: "cancelled" });
		if (write) this.#tell(write.query, before, this.#shown(part));
		this.#report(part);
	}

	list(query: URLSearchParams) {
		if (this.entry.accessRole === "freeBusyReader") {
			throw notCovered("list of events without their details");
		}
		const cursor = query.get("syncToken");
		if (cursor !== null) {
			const refused = NOT_WITH_CURSOR.find((name) => query.has(name));
			if (refused || query.get("showDeleted") === "false") {
				throw new ApiError(
					400,
					"invalid",
					`Sync token cannot be used with ${refused ?? "showDeleted=false"}.`,
				);
			}
		}
		only(query, [
			"syncToken",
			"pageToken",
			"maxResults",
			"showDeleted",
			"showHiddenInvitations",
			"iCalUID",
			"singleEvents",
		]);
		if (query.get("singleEvents") === "true") {
			throw notCovered("singleEvents=true");
		}
		const showDeleted = query.get("showDeleted") === "true";
		const showHidden = query.get("showHiddenInvitations") === "true";
		const uid = query.get("iCalUID");
		const size = pageSize(query, PAGE_DEFAULT, PAGE_LIMIT);

		const read = this.#readOf(query);
		const matching = [...this.#parts.values()].filter((part) => {
			if (part.order <= read.after) return false;
			if (uid !== null && this.#shown(part).iCalUID !== uid) return false;
			if (read.since !== undefined) {
				return part.change > read.since && !part.hidden;
			}
			return (
				(showDeleted || !this.#isGone(part)) && (showHidden || !part.hidden)
			);
		});
		const page = matching.slice(0, size);
		const { calendar, epoch, parameters, since, until } = read;
		const of: PageOf = { calendar, epoch, parameters };
		return {
			kind: "calendar#events",
			etag: `"${this.#change}"`,
			summary: this.entry.summary,
			updated: new Date(this.world.now()).toISOString(),
			timeZone: this.entry.timeZone,
			accessRole: this.entry.accessRole,
			defaultReminders: [],
			items: page.map((part) => this.#listed(part, showDeleted)),
			...(matching.length > size
				? {
						nextPageToken: seal({
							...of,
							since,
							until,
							after: page.at(-1)?.order,
						}),
					}
				: { nextSyncToken: seal({ ...of, since: until }) }),
		};
	}

	/** The dates of a series, from Google's own count. */
	instances(eventId: string, query: URLSearchParams) {
		only(query, ["originalStart", "maxResults", "pageToken", "showDeleted"]);
		const series = this.#find(eventId);
		const size = pageSize(query, PAGE_DEFAULT, PAGE_LIMIT);
		const skip = Number(query.get("pageToken") ?? 0);
		const asked = query.get("originalStart");
		const items: GoogleEvent[] = [];
		let seen = 0;
		let more = false;
		for (const original of this.#datesOf(series)) {
			if (asked !== null) {
				if (millisOf(original) > Date.parse(asked)) break;
				if (millisOf(original) < Date.parse(asked)) continue;
			}
			const event = this.#shown(this.#dateOf(series, original));
			if (!isLive(event) && query.get("showDeleted") !== "true") continue;
			seen += 1;
			if (seen <= skip) continue;
			if (items.length === size) {
				more = true;
				break;
			}
			items.push(event);
		}
		return {
			kind: "calendar#events",
			summary: this.entry.summary,
			timeZone: this.entry.timeZone,
			accessRole: this.entry.accessRole,
			items,
			...(more && { nextPageToken: String(skip + size) }),
		};
	}

	/** Which changes a request asks for, and from where. */
	#readOf(query: URLSearchParams): PageToken {
		const asked = new URLSearchParams(query);
		asked.delete("pageToken");
		asked.delete("syncToken");
		asked.sort();
		const parameters = asked.toString();
		const fresh: PageToken = {
			calendar: this.entry.id,
			epoch: this.#epoch,
			parameters,
			until: this.#change,
			after: 0,
		};
		const cursor = query.get("syncToken");
		const pageToken = query.get("pageToken");
		const from = cursor === null ? undefined : unseal(cursor, "syncToken");
		const page =
			pageToken === null
				? undefined
				: unseal<PageToken>(pageToken, "pageToken");
		for (const token of [from, page]) {
			if (token === undefined) continue;
			if (
				token.calendar !== this.entry.id ||
				token.parameters !== parameters ||
				token.since !== from?.since
			) {
				throw new ApiError(
					400,
					"invalid",
					"The token belongs to a request with other parameters.",
				);
			}
			if (token.epoch !== this.#epoch) {
				throw new ApiError(
					410,
					"fullSyncRequired",
					"Sync token is no longer valid, a full sync is required.",
					"calendar",
					"syncToken",
				);
			}
		}
		return page ?? { ...fresh, since: from?.since };
	}

	#newId() {
		return randomUUID().replaceAll("-", "");
	}

	#refuseReader() {
		if (/reader/i.test(this.entry.accessRole ?? "")) {
			throw new ApiError(
				403,
				"requiredAccessLevel",
				"You need to have writer access to this calendar.",
				"calendar",
			);
		}
	}

	#guard(part: Part, { ifMatch }: Write) {
		this.#refuseReader();
		if (ifMatch !== undefined && ifMatch !== this.#shown(part).etag) {
			throw new ApiError(
				412,
				"conditionNotMet",
				"Precondition Failed",
				"global",
				"If-Match",
			);
		}
	}

	#find(eventId: string): Part {
		const known = this.#parts.get(eventId);
		if (known) return known;
		const [, seriesId, stamp] = eventId.match(DATE_ID) ?? [];
		const series = this.#parts.get(seriesId ?? "");
		if (series === undefined || stamp === undefined) throw notFound();
		const original = this.#onSeries(series, stamp);
		if (original === undefined) throw notFound();
		return this.#dateOf(series, original);
	}

	#datesOf({ fields }: Part) {
		if (!fields.start || !fields.recurrence) return [];
		return datesOf(fields.start, fields.recurrence, this.entry.timeZone);
	}

	#onSeries(series: Part, stamp: string): EventTime | undefined {
		for (const original of this.#datesOf(series)) {
			const at = stampOf(original);
			if (at === stamp) return original;
			if (at > stamp) return undefined;
		}
	}

	/** The stored part for a date, or one that nobody changed yet and isn't stored. */
	#dateOf(series: Part, original: EventTime): Part {
		const id = `${series.id}_${stampOf(original)}`;
		return (
			this.#parts.get(id) ?? {
				...series,
				id,
				fields: {},
				date: { series, original },
			}
		);
	}

	#isGone(part: Part) {
		const cancelled = !isLive(this.#shown(part));
		return cancelled && !(part.date && isLive(part.date.series.fields));
	}

	#fieldsOf({ fields, date }: Part): EventFields {
		if (!date) return fields;
		const { series, original } = date;
		const { start = {}, end = {}, recurrence: _, ...shared } = series.fields;
		const length = millisOf(end) - millisOf(start);
		const all = {
			...shared,
			start: original,
			end: {
				...shift(original, length, this.entry.timeZone),
				...(end.timeZone && { timeZone: end.timeZone }),
			},
			...fields,
		};
		return {
			...withoutNulls(all),
			...(!isLive(series.fields) && { status: "cancelled" }),
			recurringEventId: series.id,
			originalStartTime: original,
		};
	}

	#shown(part: Part): GoogleEvent {
		const fields = this.#fieldsOf(part);
		return {
			kind: "calendar#event",
			etag: `"${part.change}"`,
			id: part.id,
			status: "confirmed",
			htmlLink: `https://www.google.com/calendar/event?eid=${part.id}`,
			created: new Date(part.created).toISOString(),
			updated: new Date(part.updated).toISOString(),
			creator: { email: fields.organizer?.email ?? this.entry.id },
			...fields,
		};
	}

	/** A cancelled event in a list has little more than its ids. */
	#listed(part: Part, showDeleted: boolean): GoogleEvent {
		const event = this.#shown(part);
		const isShort = event.status === "cancelled" && (!showDeleted || part.date);
		if (!isShort) return event;
		const { kind, etag, id, status, recurringEventId, originalStartTime } =
			event;
		return {
			kind,
			etag,
			id,
			status,
			...(recurringEventId && { recurringEventId, originalStartTime }),
		};
	}

	#create(id: string, fields: EventFields, hidden = false): GoogleEvent {
		const now = this.world.now();
		const organizer = fields.organizer ?? { email: this.entry.id };
		const part: Part = {
			id,
			order: ++this.#order,
			change: 0,
			created: now,
			updated: now,
			hidden,
			fields: {},
		};
		const kept = checked(
			{
				status: "confirmed",
				iCalUID: `${id}@google.com`,
				sequence: 0,
				reminders: { useDefault: true },
				eventType: "default",
				...fields,
				organizer: {
					...organizer,
					...(organizer.email === this.entry.id && { self: true }),
				},
			},
			this.entry,
		);
		this.#store(part, kept);
		this.#report(part);
		return this.#shown(part);
	}

	/** Attachments and the meeting change only when the request says it knows them. */
	#covered(
		next: EventFields,
		current: EventFields,
		query: URLSearchParams,
	): EventFields {
		const covered = { ...next };
		if (query.get("supportsAttachments") !== "true") {
			covered.attachments = current.attachments;
		}
		if (query.get("conferenceDataVersion") !== "1") {
			covered.conferenceData = current.conferenceData;
		} else {
			// Google ignores a request that it already did.
			const asked = covered.conferenceData?.createRequest;
			if (asked && !same(asked, current.conferenceData?.createRequest)) {
				throw notCovered("conferenceData.createRequest");
			}
		}
		return withoutNulls(covered);
	}

	#save(
		eventId: string,
		write: Write | undefined,
		change: (current: EventFields) => EventFields,
	): GoogleEvent {
		const part = this.#find(eventId);
		if (write) {
			only(write.query, [
				"sendUpdates",
				"supportsAttachments",
				"conferenceDataVersion",
			]);
			this.#guard(part, write);
		}
		const before = this.#shown(part);
		const { organizer, recurringEventId, originalStartTime } = before;
		const asked = change(writable(before));
		const next = checked(
			{
				...(write ? this.#covered(asked, before, write.query) : asked),
				organizer,
			},
			this.entry,
		);
		if (write && !organizer?.self) refuseGuestSettings(before, next);
		if ((next.sequence ?? 0) < (before.sequence ?? 0)) {
			throw new ApiError(400, "invalid", "Invalid sequence value.");
		}
		const moved = (["start", "end", "recurrence"] as const).some(
			(name) => !same(before[name], next[name]),
		);
		if (moved && next.sequence === before.sequence) {
			next.sequence = (before.sequence ?? 0) + 1;
		}
		const onItsOwn = recurringEventId && !part.date;
		this.#store(part, {
			...next,
			...(onItsOwn && { recurringEventId, originalStartTime }),
		});
		const after = this.#shown(part);
		if (write) this.#tell(write.query, before, after);
		this.#report(part);
		return after;
	}

	#report(part: Part) {
		if (!part.hidden) this.world.changed(this);
	}

	/** Gives the part its new fields and version, and its dates theirs when it is a series. */
	#store(part: Part, fields: EventFields) {
		const dates = [...this.#parts.values()].filter(
			({ date }) => date?.series === part,
		);
		const before = dates.map((date) => this.#shown(date));
		const onlyReminders = same(
			{ ...writable(this.#fieldsOf(part)), reminders: 0 },
			{ ...writable(fields), reminders: 0 },
		);
		const stored = this.#parts.has(part.id);
		if (!stored && part.date) part.order = ++this.#order;
		this.#parts.set(part.id, part);
		part.fields = part.date ? this.#differences(part, fields) : fields;
		this.#touch(part, !onlyReminders);
		if (this.#answered(part)) part.hidden = false;

		for (const [index, date] of dates.entries()) {
			const shown = before[index];
			if (!this.#onSeries(part, stampOf(date.date?.original ?? {}))) {
				this.#parts.delete(date.id);
			} else if (isLive(shown) && !same(shown, this.#shown(date))) {
				this.#touch(date, true);
			}
		}
	}

	#touch(part: Part, isUpdate: boolean) {
		part.change = ++this.#change;
		if (isUpdate) part.updated = this.world.now();
	}

	#differences(part: Part, fields: EventFields): EventFields {
		const plain = this.#fieldsOf({ ...part, fields: {} });
		const names = Object.keys({ ...plain, ...fields }) as (keyof EventFields)[];
		return Object.fromEntries(
			names
				.filter(
					(name) => !["recurringEventId", "originalStartTime"].includes(name),
				)
				.filter((name) => !same(plain[name], fields[name]))
				.map((name) => [name, fields[name] ?? null]),
		);
	}

	#ownLine(event: EventFields): Attendee | undefined {
		return event.attendees?.find(({ self }) => self);
	}

	#answered(part: Part) {
		const answer = this.#ownLine(this.#fieldsOf(part))?.responseStatus;
		return answer !== undefined && answer !== "needsAction";
	}

	/** Mails the people that Google mails for a write. */
	#tell(
		query: URLSearchParams,
		before: GoogleEvent | undefined,
		after: GoogleEvent,
	) {
		const whom = query.get("sendUpdates") ?? "externalOnly";
		const send = (to: string, kind: GuestMessage["kind"]) => {
			if (whom === "none") return;
			if (whom === "externalOnly" && this.world.isAtGoogle(to)) return;
			this.world.messages.push({
				to,
				kind,
				calendarId: this.entry.id,
				eventId: after.id,
			});
		};
		if (!after.organizer?.self) {
			const answers = [before, after].map((event) => {
				const line = event && this.#ownLine(event);
				return [line?.responseStatus, line?.comment, isLive(event)];
			});
			if (after.organizer && !same(answers[0], answers[1])) {
				send(after.organizer.email, "Answer");
			}
			return;
		}
		const guestsOf = (event?: GoogleEvent) =>
			isLive(event)
				? (event.attendees ?? [])
						.filter(({ self }) => !self)
						.map(({ email }) => email)
				: [];
		const had = guestsOf(before);
		const has = guestsOf(after);
		const changed = !before || !same(sharedPart(before), sharedPart(after));
		for (const guest of had) {
			if (!has.includes(guest)) send(guest, "Cancellation");
		}
		for (const guest of has) {
			if (!had.includes(guest)) send(guest, "Invitation");
			else if (changed) send(guest, "Update");
		}
	}
}

export interface Write {
	query: URLSearchParams;
	ifMatch?: string;
}
