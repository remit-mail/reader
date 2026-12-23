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
import { CALENDAR_WORK, CalendarWork } from "./work.js";

export const CALENDAR_SUBSCRIPTION_TIMEOUT_MS = 30_000;

export const CALENDAR_SUBSCRIPTION_MAX_BYTES = 10 * 1024 * 1024;
/** The events of a feed once it is cut, each with the time zones it names. */
const SPLIT_MAX_LENGTH = 10 * CALENDAR_SUBSCRIPTION_MAX_BYTES;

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

export type CalendarFeedFetch =
	| { ok: true; value: string }
	| { ok: false; reason: string };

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
}

export interface CalendarFeedWrite {
	/**
	 * The subscription was paused, removed or replaced while its feed was being
	 * read, or another read stored other events, so the rest was not written.
	 */
	paused: boolean;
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
	| { ok: false; reason: string };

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
	if (declared > CALENDAR_SUBSCRIPTION_MAX_BYTES) {
		await response.value.body?.cancel();
		return { ok: false, reason: TOO_LARGE };
	}

	const { body } = response.value;
	if (!body) return { ok: true, value: "" };
	return readCapped(body).then(
		(read) => read,
		(error: unknown) => ({ ok: false, reason: unreachableReason(error) }),
	);
};

const TOO_LARGE = "the feed is larger than 10 MB";
const TOO_MUCH_WORK = "the events in the feed take too long to work out";

/**
 * Reads a body a chunk at a time and stops at the cap. A feed sent chunked
 * carries no length to refuse up front, so counting as it arrives is the only
 * thing that keeps an endless body out of memory.
 */
const readCapped = async (
	body: ReadableStream<Uint8Array>,
): Promise<CalendarFeedFetch> => {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let received = 0;
	let text = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		received += value.byteLength;
		if (received > CALENDAR_SUBSCRIPTION_MAX_BYTES) {
			await reader.cancel();
			return { ok: false, reason: TOO_LARGE };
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
		if (size > SPLIT_MAX_LENGTH) {
			return calendarFailure("MalformedIcalendar", TOO_LARGE);
		}
		resources.push({ uid, resourceName: resourceNameOf(uid), icalData });
	}

	return { ok: true, value: { resources, unreadable, unreadableNames } };
};

const feedErrorOf = (write: CalendarFeedWrite): string =>
	write.skipped === 0
		? ""
		: `${write.skipped} ${write.skipped === 1 ? "event" : "events"} in the feed could not be stored`;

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
 * Commits what a fetch brought, or nothing when the subscription or what it
 * holds changed since it was read. Answers whether it was committed.
 */
const commitForSubscription = async (
	store: ICalendarStore,
	target: CalendarSubscriptionTarget,
	writes: readonly CalendarWrite[],
	patch?: UpdateCalendarCollectionInput,
): Promise<boolean> => {
	const {
		accountConfigId,
		calendarId,
		createdAt,
		syncSequence,
		subscriptionFetchedAt,
	} = target;
	return store
		.commit([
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
		])
		.then(
			() => true,
			async (error: unknown) => {
				const current = await findSubscription(store, target);
				if (current && isAsRead(current, target)) throw error;
				return false;
			},
		);
};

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
 * events that were worked out, says so on the collection and removes nothing.
 * The next refresh goes on after them.
 */
export const writeCalendarFeed = async (
	store: ICalendarStore,
	target: CalendarSubscriptionTarget,
	split: CalendarFeedSplit,
	now: number,
): Promise<CalendarFeedWrite> => {
	const write: CalendarFeedWrite = {
		paused: false,
		written: 0,
		unchanged: 0,
		removed: 0,
		skipped: 0,
	};
	const current = await findSubscription(store, target);
	if (!current) return { ...write, paused: true };

	const { accountConfigId, calendarId } = target;
	const { changed, gone } = await compareWithStored(store, calendarId, split);
	// Another read may have stored these very events already. Then this one has
	// nothing to replace, and only says that the calendar was checked.
	const nothingToStore = changed.length === 0 && gone.length === 0;
	if (!nothingToStore && !isAsRead(current, target)) {
		return { ...write, paused: true };
	}

	write.unchanged = split.resources.length - changed.length;
	write.skipped = split.unreadable;
	let { syncSequence } = current;
	let part: CalendarWrite[] = [];
	let size = 0;
	const commitPart = async (
		patch?: UpdateCalendarCollectionInput,
	): Promise<boolean> => {
		const committed = await commitForSubscription(
			store,
			{
				...target,
				syncSequence,
				subscriptionFetchedAt: current.subscriptionFetchedAt,
			},
			part,
			patch,
		);
		// Every put and every delete raises it by one.
		syncSequence += part.length;
		part = [];
		size = 0;
		return committed;
	};
	const add = async (next: CalendarWrite): Promise<boolean> => {
		const fits = part.length === 0 || size + sizeOf(next) <= PART_SIZE;
		const committed = fits || (await commitPart());
		part.push(next);
		size += sizeOf(next);
		return committed;
	};

	const work = new CalendarWork(CALENDAR_WORK);
	for (const resource of changed) {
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
			const committed = await commitPart({
				subscriptionCheckedAt: now,
				subscriptionError: TOO_MUCH_WORK,
			});
			return { ...write, paused: !committed };
		}
		if (!put.ok) {
			write.skipped += 1;
			continue;
		}
		if (!(await add(put.value))) return { ...write, paused: true };
		write.written += 1;
	}
	for (const calendarObjectId of gone) {
		const removal = deleteCalendarObjectWrite({
			accountConfigId,
			calendarId,
			calendarObjectId,
		});
		if (!(await add(removal))) return { ...write, paused: true };
		write.removed += 1;
	}
	// Never back to before a later read that stored these very events.
	const checkedAt = Math.max(now, current.subscriptionFetchedAt);
	const committed = await commitPart({
		subscriptionCheckedAt: checkedAt,
		subscriptionFetchedAt: checkedAt,
		subscriptionError: truncate(feedErrorOf(write)),
	});
	return { ...write, paused: !committed };
};

/** Records a refresh that stored nothing, and why. Every stored event stays. */
export const recordCalendarFeedFailure = async (
	store: ICalendarStore,
	target: CalendarSubscriptionTarget,
	reason: string,
	now: number,
): Promise<void> => {
	const current = await findSubscription(store, target);
	if (!current || !isAsRead(current, target)) return;
	await commitForSubscription(store, target, [], {
		subscriptionCheckedAt: now,
		subscriptionError: truncate(reason),
	});
};

/** Fetches and cuts a feed, or answers why it cannot be stored. */
export const readCalendarFeed = async (
	url: string,
	fetcher: CalendarFeedFetcher = fetch,
): Promise<
	{ ok: true; value: CalendarFeedSplit } | { ok: false; reason: string }
> => {
	const fetched = await fetchCalendarFeed(url, fetcher);
	if (!fetched.ok) return fetched;
	const split = await splitCalendarFeed(fetched.value);
	// The parser's message quotes what the feed answered, and a page can name its
	// own address, so none of it goes into the reason.
	if (!split.ok) return { ok: false, reason: "the feed is not a calendar" };
	return split;
};

/**
 * One refresh of one subscription. A feed that cannot be read
 * records its reason on the collection and removes nothing.
 */
export const refreshCalendarSubscription = async (
	store: ICalendarStore,
	collection: CalendarCollectionItem,
	now: number,
	fetcher: CalendarFeedFetcher = fetch,
): Promise<CalendarSubscriptionRefresh> => {
	const feed = await readCalendarFeed(collection.subscriptionUrl, fetcher);
	if (!feed.ok) {
		await recordCalendarFeedFailure(store, collection, feed.reason, now);
		return feed;
	}
	const write = await writeCalendarFeed(store, collection, feed.value, now);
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
