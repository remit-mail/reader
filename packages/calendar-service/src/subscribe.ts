import { createHash } from "node:crypto";
import type {
	CalendarCollectionItem,
	CalendarWrite,
	ICalendarStore,
	UpdateCalendarCollectionInput,
} from "@remit/data-ports";
import ICAL from "ical.js";
import { type CalendarResult, calendarFailure } from "./errors.js";
import { nestsTooDeep, readCalendarComponent } from "./parse.js";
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

export type CalendarFeedFetcher = (
	url: string,
	init: RequestInit,
) => Promise<Response>;

export interface CalendarFeedFailure {
	ok: false;
	reason: string;
	/** The host's limit, when the feed is larger than that. */
	maxMegabytes?: string;
}

export type CalendarFeedFetch =
	| { ok: true; value: string }
	| CalendarFeedFailure;

export interface CalendarFeedResource {
	uid: string;
	resourceName: string;
	icalData: string;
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

const unreachableReason = (error: unknown): string => {
	if (error instanceof Error && error.name === "TimeoutError") {
		return `the feed did not answer within ${CALENDAR_SUBSCRIPTION_TIMEOUT_MS / 1000} seconds`;
	}
	const cause =
		error instanceof Error && error.cause instanceof Error
			? error.cause
			: undefined;
	const code =
		cause && "code" in cause && typeof cause.code === "string"
			? cause.code
			: undefined;
	return code
		? `the feed could not be reached (${code})`
		: "the feed could not be reached";
};

/**
 * Reads a subscription's feed. Every failure is a returned reason that a
 * person can act on and that never repeats the URL: for a Google secret
 * address the URL is the whole credential, and the reason is stored on the
 * collection and drawn in the calendar view.
 */
export const fetchCalendarFeed = async (
	url: string,
	fetcher: CalendarFeedFetcher = fetch,
	maxBytes: number = CALENDAR_SUBSCRIPTION_MAX_BYTES,
): Promise<CalendarFeedFetch> => {
	const response = await fetcher(url, {
		headers: { accept: "text/calendar, */*;q=0.5" },
		redirect: "follow",
		signal: AbortSignal.timeout(CALENDAR_SUBSCRIPTION_TIMEOUT_MS),
	}).then(
		(value) => ({ ok: true, value }) as const,
		(error: unknown) =>
			({ ok: false, reason: unreachableReason(error) }) as const,
	);
	if (!response.ok) return response;

	const { status } = response.value;
	if (status < 200 || status > 299) {
		await response.value.body?.cancel();
		return { ok: false, reason: `the feed answered HTTP ${status}` };
	}

	const declared = Number(response.value.headers.get("content-length") ?? "0");
	if (declared > maxBytes) {
		await response.value.body?.cancel();
		return feedTooLarge(maxBytes);
	}

	const { body } = response.value;
	if (!body) return { ok: true, value: "" };
	return readCapped(body, maxBytes).then(
		(read) => read,
		(error: unknown) => ({ ok: false, reason: unreachableReason(error) }),
	);
};

const feedTooLarge = (maxBytes: number): CalendarFeedFailure => {
	const maxMegabytes = String(Number((maxBytes / (1024 * 1024)).toFixed(1)));
	return {
		ok: false,
		reason: `the feed is larger than ${maxMegabytes} MB`,
		maxMegabytes,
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
 * A resource as it would compare across two fetches. DTSTAMP is when the
 * provider exported the feed, not when the event changed — Google restamps it
 * on every fetch — so it is left out, or every refresh would rewrite every
 * event.
 */
const comparable = (icalData: string): string =>
	icalData.replace(/^DTSTAMP[;:][^\r\n]*\r?\n/gim, "");

const digestOf = (feed: string): string =>
	createHash("sha256").update(comparable(feed), "utf8").digest("hex");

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

const zonesReferencedBy = (events: ICAL.Component[]): Set<string> => {
	const zones = new Set<string>();
	for (const event of events) {
		for (const property of event.getAllProperties()) {
			const tzid = property.getParameter("tzid");
			if (typeof tzid === "string") zones.add(tzid);
		}
	}
	return zones;
};

/**
 * Cuts a whole feed into one resource per UID, the shape the calendar write
 * path stores: a series and its RECURRENCE-ID overrides travel together, with
 * the VTIMEZONEs they name, so a DST-crossing series resolves against the zone
 * the provider published.
 *
 * The feed's calendar-level properties are kept on every resource except
 * METHOD, which a stored resource never carries. A VEVENT with no UID has
 * nothing to key it by across refreshes, so it is counted and left out.
 */
export const splitCalendarFeed = async (
	icalData: string,
	maxBytes: number = CALENDAR_SUBSCRIPTION_MAX_BYTES,
): Promise<CalendarResult<CalendarFeedSplit>> => {
	const read = await readCalendarComponent(icalData);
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

	// Each part is written out once, however many resources it goes into.
	const timezones = new Map<string, { position: number; text: string }[]>();
	let position = 0;
	for (const timezone of feed.getAllSubcomponents("vtimezone")) {
		const tzid = timezone.getFirstPropertyValue("tzid");
		if (typeof tzid !== "string" || nestsTooDeep(timezone)) continue;
		const zone = { position, text: timezone.toString() };
		position += 1;
		const sameTzid = timezones.get(tzid);
		if (sameTzid) sameTzid.push(zone);
		else timezones.set(tzid, [zone]);
	}
	const byUid = new Map<string, ICAL.Component[]>();
	let unreadable = 0;
	const unreadableNames: string[] = [];
	for (const event of feed.getAllSubcomponents("vevent")) {
		const uid = event.getFirstPropertyValue("uid");
		if (typeof uid !== "string" || uid === "") {
			unreadable += 1;
			continue;
		}
		if (nestsTooDeep(event)) {
			unreadable += 1;
			unreadableNames.push(resourceNameOf(uid));
			continue;
		}
		const sameUid = byUid.get(uid);
		if (sameUid) sameUid.push(event);
		else byUid.set(uid, [event]);
	}

	const heading = feed
		.getAllProperties()
		.filter((property) => property.name !== "method")
		.map((property) =>
			ICAL.stringify.property(property.toJSON(), ICAL.design.icalendar, false),
		);
	const resources: CalendarFeedResource[] = [];
	let size = 0;
	for (const [uid, events] of byUid) {
		const icalData = [
			"BEGIN:VCALENDAR",
			...heading,
			...[...zonesReferencedBy(events)]
				.flatMap((tzid) => timezones.get(tzid) ?? [])
				.sort((left, right) => left.position - right.position)
				.map((zone) => zone.text),
			...events.map((event) => event.toString()),
			"END:VCALENDAR",
		].join("\r\n");
		size += icalData.length;
		if (size > SPLIT_GROWTH * maxBytes) {
			return calendarFailure(
				"MalformedIcalendar",
				"the feed grows too large when it is cut into events",
			);
		}
		resources.push({ uid, resourceName: resourceNameOf(uid), icalData });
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

/** What one commit holds, in about the characters its writes take. */
const PART_SIZE = 1_000_000;
const WRITE_SIZE = 1_000;
const OCCURRENCE_SIZE = 100;

const sizeOf = (write: CalendarWrite): number =>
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
	const stored = await store.repos.calendarObject.listByCalendar(calendarId);
	const storedByName = new Map(
		stored.map((object) => [object.resourceName, object.icalData]),
	);
	const inFeed = new Set([
		...split.resources.map(({ resourceName }) => resourceName),
		...split.unreadableNames,
	]);
	return {
		changed: split.resources.filter(({ resourceName, icalData }) => {
			const before = storedByName.get(resourceName);
			return (
				before === undefined || comparable(before) !== comparable(icalData)
			);
		}),
		gone: stored
			.filter(({ resourceName }) => !inFeed.has(resourceName))
			.map(({ calendarObjectId }) => calendarObjectId),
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
	// The parser's message quotes what the feed answered, and a page can name its
	// own address, so none of it goes into the reason.
	if (!split.ok) return { ok: false, reason: "the feed is not a calendar" };
	return split;
};

/**
 * One refresh of one subscription. A feed in which nothing changed since all of
 * its events were gone through is not read again. A feed that cannot be read
 * records its reason on the collection and removes nothing. It rejects when
 * another read stored something in the meantime: whoever asked for this one may
 * have asked later than for the other, so it has to run again.
 */
export const refreshCalendarSubscription = async (
	store: ICalendarStore,
	collection: CalendarCollectionItem,
	now: number,
	fetcher: CalendarFeedFetcher = fetch,
	maxBytes?: number,
): Promise<CalendarSubscriptionRefresh> => {
	const fetched = await fetchCalendarFeed(
		collection.subscriptionUrl,
		fetcher,
		maxBytes,
	);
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

/**
 * Whether a subscription is due a refresh: its last fetch, successful or not,
 * is at least `intervalMs` old.
 */
export const isSubscriptionDue = (
	collection: CalendarCollectionItem,
	now: number,
	intervalMs: number,
): boolean => now - collection.subscriptionCheckedAt >= intervalMs;
