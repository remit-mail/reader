import { createHash } from "node:crypto";
import type {
	CalendarCollectionItem,
	CalendarObjectVersion,
	CalendarWrite,
	ICalendarStore,
	UpdateCalendarCollectionInput,
} from "@remit/data-ports";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import ICAL from "ical.js";
import { type CalendarResult, calendarFailure } from "./errors.js";
import { computeEtag } from "./etag.js";
import { nestsTooDeep, readCalendarInParts } from "./parse.js";
import { deleteCalendarObjectWrite, prepareCalendarObject } from "./put.js";
import { CALENDAR_WORK, CalendarWork, FEED_READING } from "./work.js";

export const CALENDAR_SUBSCRIPTION_TIMEOUT_MS = 30_000;

/** The largest feed that is stored, unless the host says otherwise. */
export const CALENDAR_SUBSCRIPTION_MAX_BYTES = 10 * 1024 * 1024;
/** How much longer a feed may get once it is cut, each event with the time zones it names. */
const SPLIT_GROWTH = 10;

const SUBSCRIPTION_ERROR_MAX_LENGTH = 512;

const SCHEMES: Record<string, string> = {
	"http:": "http:",
	"https:": "https:",
	"webcal:": "https:",
	"webcals:": "https:",
};

/** Rejects with an error called `AddressRefused` for an address it doesn't fetch from. */
export type CalendarFeedFetcher = (
	url: string,
	init: RequestInit,
) => Promise<Response>;

export interface CalendarFeedFailure {
	ok: false;
	reason: string;
	/** The same for a client that has its own words for it, as the API gives it. */
	details:
		| { maxMegabytes: string }
		| { reason: "http_status"; httpStatus: string }
		| {
				reason:
					| "unreachable"
					| "timeout"
					| "address_refused"
					| "not_a_calendar"
					| "several_calendars";
		  };
}

export type CalendarFeedFetch =
	| { ok: true; value: string }
	| CalendarFeedFailure;

export interface CalendarFeedResource {
	readonly uid: string;
	readonly resourceName: string;
	readonly icalData: string;
}

export interface CalendarFeedSplit {
	resources: CalendarFeedResource[];
	unreadable: number;
	/** The names of those unreadable events that carry a UID. */
	unreadableNames: string[];
	/** The same for every download of a feed in which nothing changed. */
	digest: string;
}

export interface CalendarFeedWrite {
	/**
	 * The subscription was paused, removed or replaced while its feed was being
	 * read, so the rest was not written.
	 */
	paused: boolean;
	/** Something else was stored since the feed was read, so the rest was not written. */
	overtaken: boolean;
	written: number;
	unchanged: number;
	removed: number;
	skipped: number;
}

/** The subscription a feed was fetched for, as it was before the fetch. */
export type CalendarSubscriptionTarget = Pick<
	CalendarCollectionItem,
	| "accountConfigId"
	| "calendarId"
	| "urlSegment"
	| "createdAt"
	| "subscriptionUrl"
	| "syncSequence"
	| "subscriptionFetchedAt"
>;

export type CalendarSubscriptionRefresh =
	| { ok: true; value: CalendarFeedWrite }
	| CalendarFeedFailure;

/**
 * The URL a subscription is fetched from. `webcal:` is what calendar products
 * hand out for "subscribe", and means the same address over HTTPS.
 */
export const readSubscriptionUrl = (raw: string): CalendarResult<string> => {
	const trimmed = raw.trim();
	if (!URL.canParse(trimmed)) {
		return calendarFailure(
			"InvalidSubscriptionUrl",
			"the subscription address is not a URL",
		);
	}
	const url = new URL(trimmed);
	const scheme = SCHEMES[url.protocol];
	if (!scheme) {
		return calendarFailure(
			"InvalidSubscriptionUrl",
			`a subscription address starts with http, https or webcal, not ${url.protocol.replace(/:$/, "")}`,
		);
	}
	if (url.username !== "" || url.password !== "") {
		return calendarFailure(
			"InvalidSubscriptionUrl",
			"a subscription address carries no user name or password",
		);
	}
	const address = new URL(`${scheme}${trimmed.slice(url.protocol.length)}`);
	return { ok: true, value: address.toString() };
};

const truncate = (reason: string): string =>
	reason.length <= SUBSCRIPTION_ERROR_MAX_LENGTH
		? reason
		: `${reason.slice(0, SUBSCRIPTION_ERROR_MAX_LENGTH - 1)}…`;

const feedUnreachable = (error: unknown): CalendarFeedFailure => {
	if (error instanceof Error && error.name === "TimeoutError") {
		return {
			ok: false,
			reason: `the feed did not answer within ${CALENDAR_SUBSCRIPTION_TIMEOUT_MS / 1000} seconds`,
			details: { reason: "timeout" },
		};
	}
	if (error instanceof Error && error.name === "AddressRefused") {
		return {
			ok: false,
			reason:
				"this address can't be used, because a subscription needs an address on the public internet",
			details: { reason: "address_refused" },
		};
	}
	const cause =
		error instanceof Error && error.cause instanceof Error
			? error.cause
			: undefined;
	const code =
		cause && "code" in cause && typeof cause.code === "string"
			? cause.code
			: undefined;
	return {
		ok: false,
		reason: code
			? `the feed could not be reached (${code})`
			: "the feed could not be reached",
		details: { reason: "unreachable" },
	};
};

type CalendarFeedAnswer = { ok: true; value: Response } | CalendarFeedFailure;

/**
 * Asks for a subscription's feed, of which `downloadCalendarFeed` reads what it
 * answers. Every failure is a returned reason that a person can act on and that
 * never repeats the URL: for a Google secret address the URL is the whole
 * credential, and the reason is stored on the collection and drawn in the
 * calendar view.
 */
export const askCalendarFeed = async (
	url: string,
	fetcher: CalendarFeedFetcher = fetch,
): Promise<CalendarFeedAnswer> => {
	const response = await fetcher(url, {
		headers: { accept: "text/calendar, */*;q=0.5" },
		redirect: "follow",
		signal: AbortSignal.timeout(CALENDAR_SUBSCRIPTION_TIMEOUT_MS),
	}).then((value) => ({ ok: true, value }) as const, feedUnreachable);
	if (!response.ok) return response;

	const { status } = response.value;
	if (status < 200 || status > 299) {
		await response.value.body?.cancel();
		return {
			ok: false,
			reason: `the feed answered HTTP ${status}`,
			details: { reason: "http_status", httpStatus: String(status) },
		};
	}
	return response;
};

export const downloadCalendarFeed = async (
	answer: CalendarFeedAnswer,
	maxBytes: number = CALENDAR_SUBSCRIPTION_MAX_BYTES,
): Promise<CalendarFeedFetch> => {
	if (!answer.ok) return answer;
	const { body, headers } = answer.value;
	const declared = Number(headers.get("content-length") ?? "0");
	if (declared > maxBytes) {
		await body?.cancel();
		return feedTooLarge(maxBytes);
	}

	if (!body) return { ok: true, value: "" };
	return readCapped(body, maxBytes).catch(feedUnreachable);
};

export const fetchCalendarFeed = async (
	url: string,
	fetcher?: CalendarFeedFetcher,
	maxBytes?: number,
): Promise<CalendarFeedFetch> =>
	downloadCalendarFeed(await askCalendarFeed(url, fetcher), maxBytes);

const feedTooLarge = (maxBytes: number): CalendarFeedFailure => {
	const maxMegabytes = String(Number((maxBytes / (1024 * 1024)).toFixed(1)));
	return {
		ok: false,
		reason: `the feed is larger than ${maxMegabytes} MB`,
		details: { maxMegabytes },
	};
};
const TOO_MUCH_WORK = "the events in the feed take too long to work out";

/**
 * Reads a body a chunk at a time and stops at the cap. A feed sent chunked
 * carries no length to refuse up front, so counting as it arrives is the only
 * thing that keeps an endless body out of memory.
 */
const readCapped = async (
	body: ReadableStream<Uint8Array>,
	maxBytes: number,
): Promise<CalendarFeedFetch> => {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let received = 0;
	let text = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		received += value.byteLength;
		if (received > maxBytes) {
			await reader.cancel();
			return feedTooLarge(maxBytes);
		}
		text += decoder.decode(value, { stream: true });
	}
	return { ok: true, value: text + decoder.decode() };
};

/**
 * DTSTAMP is when the provider exported the feed, not when the event changed —
 * Google restamps it on every fetch — so it doesn't count when two fetches are
 * compared, or every refresh would rewrite every event.
 */
const EXPORT_STAMPS = /^DTSTAMP[;:][^\r\n]*\r?\n/gim;

const digestOf = (feed: string): string =>
	computeEtag(feed.replace(EXPORT_STAMPS, ""));

/**
 * Whether a resource is stored as it is in the feed, export stamps aside. With
 * the stored stamp in place of its own it then has the tag of the stored one. A
 * resource whose stored VEVENTs don't share one stamp is only recognized while
 * the provider leaves its stamps alone.
 */
const isAsStored = (
	{ etag, exportStamp }: CalendarObjectVersion,
	icalData: string,
): boolean =>
	computeEtag(icalData) === etag ||
	computeEtag(icalData.replace(EXPORT_STAMPS, () => exportStamp)) === etag;

/** How far the events of a feed were gone through. */
interface FeedProgress {
	/** How many of them could not be stored. */
	skipped: number;
	/** The event to go on at, or nothing when all of them were gone through. */
	next?: number | undefined;
}

/**
 * What the progress holds for: this code, this feed, the time zone it was read
 * in and the events that are stored. Every put and delete raises the sequence.
 */
const cursorOf = (
	digest: string,
	timezone: string,
	syncSequence: number,
): string => `${FEED_READING}:${digest}:${timezone}:${syncSequence}:`;

const progressIn = (
	{ syncCursor, timezone, syncSequence }: CalendarCollectionItem,
	digest: string,
): FeedProgress | null => {
	const cursor = cursorOf(digest, timezone, syncSequence);
	if (!syncCursor.startsWith(cursor)) return null;
	const [skipped = 0, next] = syncCursor
		.slice(cursor.length)
		.split(":")
		.map(Number);
	return { skipped, next };
};

const resourceNameOf = (uid: string): string =>
	`${createHash("sha256").update(uid, "utf8").digest("hex").slice(0, 40)}.ics`;

const zonesReferencedBy = (event: ICAL.Component): string[] => {
	const zones = new Set<string>();
	for (const property of event.getAllProperties()) {
		const tzid = property.getParameter("tzid");
		if (typeof tzid === "string") zones.add(tzid);
	}
	return [...zones];
};

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** A text that ical.js built up, without the pieces it is made of. */
const inOnePiece = (text: string): string =>
	decoder.decode(encoder.encode(text));

/** What the events of one feed share. */
interface FeedFrame {
	/** `BEGIN:VCALENDAR` and the properties of the calendar. */
	heading: string;
	/** The VTIMEZONEs by TZID, and where in the feed each one is. */
	timezones: Map<string, { position: number; text: string }[]>;
}

/** The VEVENTs under one UID. Its resource is only written out while it is used. */
class FeedEvent implements CalendarFeedResource {
	private zones: Set<string> | undefined;
	private vevents = "";

	constructor(
		readonly uid: string,
		private readonly frame: FeedFrame,
	) {}

	add(vevent: ICAL.Component): void {
		this.vevents += `${inOnePiece(vevent.toString())}\r\n`;
		for (const zone of zonesReferencedBy(vevent)) {
			this.zones ??= new Set();
			this.zones.add(zone);
		}
	}

	get resourceName(): string {
		return resourceNameOf(this.uid);
	}

	get icalData(): string {
		const { heading, timezones } = this.frame;
		const zones = [...(this.zones ?? [])]
			.flatMap((tzid) => timezones.get(tzid) ?? [])
			.sort((left, right) => left.position - right.position)
			.map(({ text }) => `${text}\r\n`);
		return [heading, ...zones, this.vevents, "END:VCALENDAR"].join("");
	}
}

/**
 * Cuts a whole feed into one resource per UID, the shape the calendar write
 * path stores: a series and its RECURRENCE-ID overrides travel together, with
 * the VTIMEZONEs they name, so a DST-crossing series resolves against the zone
 * the provider published. It goes through the feed event by event and keeps the
 * text of each.
 *
 * The feed's calendar-level properties are kept on every resource except
 * METHOD, which a stored resource never carries. A VEVENT with no UID has
 * nothing to key it by across refreshes, so it is counted and left out.
 */
export const splitCalendarFeed = async (
	icalData: string,
	maxBytes: number = CALENDAR_SUBSCRIPTION_MAX_BYTES,
): Promise<CalendarResult<CalendarFeedSplit>> => {
	const frame: FeedFrame = { heading: "", timezones: new Map() };
	const byUid = new Map<string, FeedEvent>();
	const unreadableNames: string[] = [];
	let unreadable = 0;
	let position = 0;
	const addTimezone = (timezone: ICAL.Component): void => {
		const tzid = timezone.getFirstPropertyValue("tzid");
		if (typeof tzid !== "string" || nestsTooDeep(timezone)) return;
		const zone = { position, text: inOnePiece(timezone.toString()) };
		position += 1;
		const sameTzid = frame.timezones.get(tzid);
		if (sameTzid) sameTzid.push(zone);
		else frame.timezones.set(tzid, [zone]);
	};
	const addEvent = (vevent: ICAL.Component): void => {
		const uid = vevent.getFirstPropertyValue("uid");
		if (typeof uid !== "string" || uid === "") {
			unreadable += 1;
			return;
		}
		if (nestsTooDeep(vevent)) {
			unreadable += 1;
			unreadableNames.push(resourceNameOf(uid));
			return;
		}
		const event = byUid.get(uid) ?? new FeedEvent(uid, frame);
		byUid.set(uid, event);
		event.add(vevent);
	};
	const read = readCalendarInParts(icalData, (part) => {
		if (part.name === "vtimezone") addTimezone(part);
		if (part.name === "vevent") addEvent(part);
	});
	if (!read.ok) return read;
	const feed = read.value;
	if (feed.name !== "vcalendar") {
		return calendarFailure(
			"NotACalendar",
			feed.name
				? `expected a VCALENDAR, found ${feed.name.toUpperCase()}`
				: "expected a VCALENDAR, found nothing",
		);
	}

	frame.heading = [
		"BEGIN:VCALENDAR",
		...feed
			.getAllProperties()
			.filter((property) => property.name !== "method")
			.map((property) =>
				ICAL.stringify.property(
					property.toJSON(),
					ICAL.design.icalendar,
					false,
				),
			),
		"",
	].join("\r\n");
	const resources = [...byUid.values()];
	let size = 0;
	for (const resource of resources) {
		size += resource.icalData.length;
		if (size > SPLIT_GROWTH * maxBytes) {
			return calendarFailure(
				"MalformedIcalendar",
				"the feed grows too large when it is cut into events",
			);
		}
	}

	return {
		ok: true,
		value: {
			resources,
			unreadable,
			unreadableNames,
			digest: digestOf(icalData),
		},
	};
};

const feedErrorOf = ({ skipped }: FeedProgress): string =>
	skipped === 0
		? ""
		: `${skipped} ${skipped === 1 ? "event" : "events"} in the feed could not be stored`;

/**
 * The subscription that was fetched, unless it was paused, removed or replaced
 * since. The feed address is compared here and not in the commit: it is a
 * password, so it stays out of the query.
 */
const findSubscription = async (
	store: ICalendarStore,
	target: CalendarSubscriptionTarget,
): Promise<CalendarCollectionItem | null> => {
	const collection = await store.repos.calendarCollection.findByUrlSegment(
		target.accountConfigId,
		target.urlSegment,
	);
	return collection?.subscriptionEnabled &&
		collection.createdAt === target.createdAt &&
		collection.subscriptionUrl === target.subscriptionUrl
		? collection
		: null;
};

/** Whether nothing was stored in the collection since the target was read. */
const isAsRead = (
	collection: CalendarCollectionItem,
	target: CalendarSubscriptionTarget,
): boolean =>
	collection.syncSequence === target.syncSequence &&
	collection.subscriptionFetchedAt === target.subscriptionFetchedAt;

/**
 * Commits what a fetch brought, or rejects when the subscription or what it
 * holds changed since it was read.
 */
const commitForSubscription = (
	store: ICalendarStore,
	{
		accountConfigId,
		calendarId,
		createdAt,
		syncSequence,
		subscriptionFetchedAt,
	}: CalendarSubscriptionTarget,
	writes: readonly CalendarWrite[],
	patch?: UpdateCalendarCollectionInput,
): Promise<unknown> =>
	store.commit([
		{
			kind: "RequireSubscription",
			accountConfigId,
			calendarId,
			createdAt,
			syncSequence,
			subscriptionFetchedAt,
		},
		...writes,
		...(patch
			? [
					{
						kind: "UpdateCollection",
						accountConfigId,
						calendarId,
						patch,
					} as const,
				]
			: []),
	]);

const NOTHING_WRITTEN: CalendarFeedWrite = {
	paused: false,
	overtaken: false,
	written: 0,
	unchanged: 0,
	removed: 0,
	skipped: 0,
};

/** Work done at a stretch, and the pause after it. */
const TURN_WORK = 500_000;
const PAUSE_MS = 50;

/** What one commit holds, in about the size of its statements. */
export const PART_SIZE = 3_000_000;
const WRITE_SIZE = 30_000;
const OCCURRENCE_SIZE = 1_500;

export const sizeOf = (write: CalendarWrite): number =>
	write.kind === "PutObject"
		? WRITE_SIZE +
			write.object.icalData.length +
			write.occurrences.length * OCCURRENCE_SIZE
		: WRITE_SIZE;

interface CalendarFeedChanges {
	/** New in the feed, or not as they are stored. */
	changed: CalendarFeedResource[];
	/** The stored objects the feed no longer has. */
	gone: string[];
}

const compareWithStored = async (
	store: ICalendarStore,
	calendarId: string,
	split: CalendarFeedSplit,
): Promise<CalendarFeedChanges> => {
	const versions = await store.repos.calendarObject.listVersions(calendarId);
	const left = new Map(
		versions.map((version) => [version.resourceName, version]),
	);
	const changed = split.resources.filter(({ resourceName, icalData }) => {
		const before = left.get(resourceName);
		left.delete(resourceName);
		return before === undefined || !isAsStored(before, icalData);
	});
	for (const name of split.unreadableNames) left.delete(name);
	return {
		changed,
		gone: [...left.keys()].map((name) =>
			deriveCalendarObjectId(calendarId, name),
		),
	};
};

/**
 * Makes a subscribed collection hold what the feed holds.
 *
 * Every resource goes through `prepareCalendarObject`, the one write path, so
 * a subscribed event is stored, projected and expanded the way any other event
 * is. A resource whose bytes have not changed is left alone, and one the feed
 * no longer carries is removed. A resource the write path refuses is counted
 * and recorded on the collection rather than failing the whole refresh; the
 * version that is stored stays.
 *
 * The writes go in parts. A refresh that stops between two of them has lost
 * nothing: what the feed no longer carries is removed last, only the last part
 * says that the calendar was checked, and the next run finds the finished parts
 * unchanged. Each part requires that nothing else was stored since the
 * collection was read before the fetch, so events that were read earlier never
 * replace later ones.
 *
 * A feed whose events ask for more work than one refresh may spend keeps the
 * events that were worked out and says so on the collection. The next refresh
 * goes on after them, and after the events that were refused. A refused event is
 * only tried again once the feed or the collection changed.
 */
export const writeCalendarFeed = async (
	store: ICalendarStore,
	target: CalendarSubscriptionTarget,
	split: CalendarFeedSplit,
	now: number,
): Promise<CalendarFeedWrite> => {
	const write = { ...NOTHING_WRITTEN };
	const current = await findSubscription(store, target);
	if (!current) return { ...write, paused: true };

	const { accountConfigId, calendarId } = target;
	const { changed, gone } = await compareWithStored(store, calendarId, split);
	// Another read may have stored these very events already. Then this one has
	// nothing to replace, and only says that the calendar was checked.
	const nothingToStore = changed.length === 0 && gone.length === 0;
	if (!nothingToStore && !isAsRead(current, target)) {
		return { ...write, overtaken: true };
	}

	const { skipped, next = 0 } = progressIn(current, split.digest) ?? {
		skipped: split.unreadable,
	};
	const goneThrough = new Set(split.resources.slice(0, next));
	write.unchanged = split.resources.length - changed.length;
	write.skipped = skipped;
	let expected: CalendarSubscriptionTarget = current;
	let part: CalendarWrite[] = [];
	let size = 0;
	const commitPart = async (
		patch?: UpdateCalendarCollectionInput,
	): Promise<boolean> => {
		const found = await findSubscription(store, expected);
		write.paused = found === null;
		write.overtaken = found !== null && !isAsRead(found, expected);
		if (write.paused || write.overtaken) return false;
		await commitForSubscription(store, expected, part, patch);
		// Every put and every delete raises it by one.
		const syncSequence = expected.syncSequence + part.length;
		expected = { ...expected, syncSequence };
		part = [];
		size = 0;
		return true;
	};
	const add = async (next: CalendarWrite): Promise<boolean> => {
		const fits = part.length === 0 || size + sizeOf(next) <= PART_SIZE;
		if (!fits && !(await commitPart())) return false;
		part.push(next);
		size += sizeOf(next);
		return true;
	};

	const work = new CalendarWork(CALENDAR_WORK);
	let turn = work.left;
	let stoppedAt: CalendarFeedResource | undefined;
	for (const resource of changed) {
		if (goneThrough.has(resource)) continue;
		if (turn - work.left > TURN_WORK) {
			await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
			turn = work.left;
		}
		const put = await prepareCalendarObject(
			current,
			{
				accountConfigId,
				calendarId,
				resourceName: resource.resourceName,
				icalData: resource.icalData,
			},
			new CalendarWork(undefined, work),
		);
		if (work.isSpent) {
			stoppedAt = resource;
			break;
		}
		if (!put.ok) {
			write.skipped += 1;
			continue;
		}
		if (!(await add(put.value))) return write;
		write.written += 1;
	}
	for (const calendarObjectId of gone) {
		const removal = deleteCalendarObjectWrite({
			accountConfigId,
			calendarId,
			calendarObjectId,
		});
		if (!(await add(removal))) return write;
		write.removed += 1;
	}
	// Never back to before a later read that stored these very events.
	const checkedAt = Math.max(now, current.subscriptionFetchedAt);
	const cursor = cursorOf(
		split.digest,
		current.timezone,
		expected.syncSequence + part.length,
	);
	await commitPart({
		subscriptionCheckedAt: checkedAt,
		...(stoppedAt
			? {
					subscriptionError: TOO_MUCH_WORK,
					syncCursor: `${cursor}${write.skipped}:${split.resources.indexOf(stoppedAt)}`,
				}
			: {
					subscriptionFetchedAt: checkedAt,
					subscriptionError: feedErrorOf(write),
					syncCursor: `${cursor}${write.skipped}`,
				}),
	});
	return write;
};

const OVERTAKEN = "the calendar was stored by another read in the meantime";

/**
 * Records a refresh that stored nothing, and why. Every stored event stays. It
 * rejects when something was stored since, because the reason may be outdated.
 */
export const recordCalendarFeedFailure = async (
	store: ICalendarStore,
	target: CalendarSubscriptionTarget,
	reason: string,
	now: number,
): Promise<void> => {
	const current = await findSubscription(store, target);
	if (!current) return;
	if (!isAsRead(current, target)) throw new Error(OVERTAKEN);
	await commitForSubscription(store, target, [], {
		subscriptionCheckedAt: now,
		subscriptionError: truncate(reason),
	});
};

/**
 * Records a refresh of a feed that was gone through to the end before, and
 * answers false for any other. It rejects when something was stored since.
 */
const skipUnchangedFeed = async (
	store: ICalendarStore,
	target: CalendarSubscriptionTarget,
	feed: string,
	now: number,
): Promise<boolean> => {
	const current = await findSubscription(store, target);
	const progress = current && progressIn(current, digestOf(feed));
	if (!progress || progress.next !== undefined) return false;
	const checkedAt = Math.max(now, current.subscriptionFetchedAt);
	await commitForSubscription(store, current, [], {
		subscriptionCheckedAt: checkedAt,
		subscriptionFetchedAt: checkedAt,
		subscriptionError: feedErrorOf(progress),
	});
	return true;
};

/** Fetches and cuts a feed, or answers why it cannot be stored. */
export const readCalendarFeed = async (
	url: string,
	fetcher: CalendarFeedFetcher = fetch,
	maxBytes?: number,
): Promise<{ ok: true; value: CalendarFeedSplit } | CalendarFeedFailure> => {
	return cutCalendarFeed(
		await fetchCalendarFeed(url, fetcher, maxBytes),
		maxBytes,
	);
};

const cutCalendarFeed = async (
	fetched: CalendarFeedFetch,
	maxBytes?: number,
): ReturnType<typeof readCalendarFeed> => {
	if (!fetched.ok) return fetched;
	const split = await splitCalendarFeed(fetched.value, maxBytes);
	if (split.ok) return split;
	// The parser's message quotes what the feed answered, and a page can name its
	// own address, so none of it goes into the reason.
	return split.error.code === "SeveralCalendars"
		? {
				ok: false,
				reason: "the feed holds more than one calendar",
				details: { reason: "several_calendars" },
			}
		: {
				ok: false,
				reason: "the feed is not a calendar",
				details: { reason: "not_a_calendar" },
			};
};

/** One refresh of one subscription: its download, and then `storeCalendarFeed`. */
export const refreshCalendarSubscription = async (
	store: ICalendarStore,
	collection: CalendarCollectionItem,
	now: number,
	fetcher: CalendarFeedFetcher = fetch,
	maxBytes?: number,
): Promise<CalendarSubscriptionRefresh> =>
	storeCalendarFeed(
		store,
		collection,
		await fetchCalendarFeed(collection.subscriptionUrl, fetcher, maxBytes),
		now,
		maxBytes,
	);

/**
 * Stores what a subscription's download answered. A feed in which nothing changed
 * since all of its events were gone through is not read again. A feed that cannot
 * be read records its reason on the collection and removes nothing. It rejects
 * when another read stored something since the collection was read: whoever asked
 * for this one may have asked later than for the other, so it has to run again.
 */
export const storeCalendarFeed = async (
	store: ICalendarStore,
	collection: CalendarCollectionItem,
	fetched: CalendarFeedFetch,
	now: number,
	maxBytes?: number,
): Promise<CalendarSubscriptionRefresh> => {
	if (
		fetched.ok &&
		(await skipUnchangedFeed(store, collection, fetched.value, now))
	) {
		return { ok: true, value: NOTHING_WRITTEN };
	}
	const feed = await cutCalendarFeed(fetched, maxBytes);
	if (!feed.ok) {
		await recordCalendarFeedFailure(store, collection, feed.reason, now);
		return feed;
	}
	const write = await writeCalendarFeed(store, collection, feed.value, now);
	if (write.overtaken) throw new Error(OVERTAKEN);
	return { ok: true, value: write };
};
