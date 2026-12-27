import type {
	CalendarResponse,
	CreateCalendarInput,
	UpdateCalendarInput,
} from "@remit/api-openapi-types";
import {
	CALENDAR_WORK,
	type CalendarFeedFetcher,
	CalendarWork,
	DEFAULT_CALENDAR_URL_SEGMENT,
	isConnected,
	isResolvableZone,
	prepareCalendarObject,
	provisionDefaultCalendar,
	provisionTaskCalendar,
	readCalendarFeed,
	readSubscriptionUrl,
	writeCalendarFeed,
} from "@remit/calendar-service";
import type {
	AccountItem,
	CalendarCollectionItem,
	CalendarWrite,
	IAccountRepository,
	IAccountSettingRepository,
	ICalendarCollectionRepository,
	ICalendarEventIndexRepository,
	ICalendarFeedTokenRepository,
	ICalendarObjectRepository,
	ICalendarStore,
	ICalendarTaskRepository,
	IOutboxMessageRepository,
	IOutboxSchedulingPartRepository,
	UpdateCalendarCollectionInput,
} from "@remit/data-ports";
import {
	type AccountConfigCreator,
	ensureAccountConfig,
} from "@remit/data-ports/account-config";
import { normalizeCalendarUrlSegment } from "@remit/data-ports/id";
import {
	AccountService,
	CalendarComponentSet,
	CalendarSource,
} from "@remit/domain-enums";
import { defaultErrorCode } from "../error.js";
import {
	requestCalendarRefresh,
	requestCalendarSync,
} from "../service/calendar-refresh.js";
import type { RemitClient } from "../service/data-client.js";
import type { QueueName } from "../service/queues.js";
import type {
	CalendarCollectionDetailOperationIds,
	CalendarDetailOperationIds,
	CalendarOperationIds,
	HandlerContext,
	OperationHandler,
} from "../types.js";

/** The calendar store, as the handlers reach it. */
export interface CalendarDeps {
	calendarCollection: ICalendarCollectionRepository;
	calendarObject: ICalendarObjectRepository;
	calendarEventIndex: ICalendarEventIndexRepository;
	calendarFeedToken: ICalendarFeedTokenRepository;
	calendarStore: ICalendarStore;
	calendarTask: ICalendarTaskRepository;
	accountConfig: AccountConfigCreator;
	accounts: Pick<IAccountRepository, "listAllByAccountConfig">;
	accountSetting: Pick<IAccountSettingRepository, "get">;
	outboxMessage: Pick<IOutboxMessageRepository, "get">;
	outboxSchedulingPart: Pick<
		IOutboxSchedulingPartRepository,
		"listByCalendarObject"
	>;
}

/** Why a calendar request was refused, in a form a client can branch on. */
export interface CalendarRefusal {
	code: string;
	message: string;
	details?: Record<string, string>;
}

/**
 * A refusal is a value here, not a throw. Every one of these is something the
 * caller sent — a window that runs backwards, a segment already taken, a
 * RECURRENCE-ID naming no occurrence — so it is an ordinary outcome of the
 * request rather than a fault of the server's.
 */
export type CalendarOutcome<T> =
	| { ok: true; value: T }
	| { ok: false; error: CalendarRefusal };

export const refuseCalendar = <T>(
	code: string,
	message: string,
	details?: Record<string, string>,
): CalendarOutcome<T> => ({
	ok: false,
	error: { code, message, ...(details && { details }) },
});

/**
 * `CalendarRefusal.code` is this module's and `@remit/calendar-service`'s own
 * routing token, in PascalCase; the API's `code` vocabulary is snake_case
 * (issue #371). Derived rather than mapped by hand, so a refusal added to
 * either producer reaches the wire under its own name instead of silently
 * collapsing into the status-class code.
 */
const wireCode = (code: string): string =>
	code.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/**
 * A 400 keeps the refusal's own code — `unknown_time_zone` and
 * `url_segment_taken` are what a client branches on, and the status class alone
 * would not distinguish them. A 404 and a 412 have nothing to add to their
 * status, so they take the shared token.
 */
export const badRequest = (error: CalendarRefusal) => ({
	statusCode: 400,
	body: {
		code: wireCode(error.code),
		message: error.message,
		...(error.details && { details: error.details }),
	},
});

export const notFound = (message: string) => ({
	statusCode: 404,
	body: { code: defaultErrorCode(404), message },
});

export const conflict = (error: CalendarRefusal) => ({
	statusCode: 409,
	body: { code: wireCode(error.code), message: error.message },
});

export const preconditionFailed = (message: string) => ({
	statusCode: 412,
	body: { code: defaultErrorCode(412), message },
});

/** The calendar half of the client, named so a handler takes only what it uses. */
export const calendarDepsOf = (client: RemitClient<never>): CalendarDeps => ({
	calendarCollection: client.calendarCollection,
	calendarObject: client.calendarObject,
	calendarEventIndex: client.calendarEventIndex,
	calendarFeedToken: client.calendarFeedToken,
	calendarStore: client.calendarStore,
	calendarTask: client.calendarTask,
	accountConfig: client.accountConfig,
	accounts: client.account,
	accountSetting: client.accountSetting,
	outboxMessage: client.outboxMessage,
	outboxSchedulingPart: client.outboxSchedulingPart,
});
const toCalendarResponse = (
	item: CalendarCollectionItem,
): CalendarResponse => ({
	calendarId: item.calendarId,
	accountConfigId: item.accountConfigId,
	urlSegment: item.urlSegment,
	displayName: item.displayName,
	color: item.color,
	componentSet: item.componentSet,
	source: item.source,
	timezone: item.timezone,
	syncSequence: item.syncSequence,
	subscriptionUrl: item.subscriptionUrl,
	subscriptionEnabled: item.subscriptionEnabled,
	subscriptionCheckedAt: item.subscriptionCheckedAt,
	subscriptionFetchedAt: item.subscriptionFetchedAt,
	subscriptionError: item.subscriptionError,
	accountId: item.accountId,
	remoteCalendarId: item.remoteCalendarId,
	readOnly: item.readOnly,
	createdAt: item.createdAt,
	updatedAt: item.updatedAt,
});

/**
 * Every collection the account config holds, provisioning the default one when
 * it holds none.
 *
 * Safe to race with itself: `calendarId` is derived from the account config and
 * the URL segment, so two first reads arriving together write the same row
 * rather than two, and the loser's write is a no-op instead of a second
 * calendar nobody asked for.
 */
export const listCalendarsFor = async (
	deps: CalendarDeps,
	accountConfigId: string,
): Promise<CalendarCollectionItem[]> => {
	const existing =
		await deps.calendarCollection.listByAccountConfig(accountConfigId);
	const hasEvents = existing.some(
		(collection) => collection.componentSet === CalendarComponentSet.VeventOnly,
	);
	const hasTasks = existing.some(
		(collection) => collection.componentSet === CalendarComponentSet.VtodoOnly,
	);
	if (hasEvents && hasTasks) return existing;

	await ensureAccountConfig(deps.accountConfig, accountConfigId);
	if (!hasEvents) {
		await provisionDefaultCalendar(deps.calendarStore, accountConfigId);
	}
	if (!hasTasks)
		await provisionTaskCalendar(deps.calendarStore, accountConfigId);
	return deps.calendarCollection.listByAccountConfig(accountConfigId);
};

/** One of the caller's collections, or a refusal naming the one they asked for. */
export const findCalendarFor = async (
	deps: CalendarDeps,
	accountConfigId: string,
	calendarId: string,
): Promise<CalendarOutcome<CalendarCollectionItem>> => {
	const collections =
		await deps.calendarCollection.listByAccountConfig(accountConfigId);
	const found = collections.find(
		(collection) => collection.calendarId === calendarId,
	);
	if (!found) {
		return refuseCalendar(
			"NotFound",
			`no calendar ${calendarId} on this account`,
		);
	}
	return { ok: true, value: found };
};

/**
 * These calendars without the connected ones that are off, or whose account
 * doesn't sync calendars. They get no news, so nobody should plan by them.
 */
export const turnedOnOf = (
	accounts: readonly AccountItem[],
	collections: CalendarCollectionItem[],
): CalendarCollectionItem[] => {
	const syncing = new Set(
		accounts
			.filter(({ syncedServices }) =>
				syncedServices.includes(AccountService.Calendar),
			)
			.map(({ accountId }) => accountId),
	);
	return collections.filter(
		(collection) =>
			!isConnected(collection) ||
			(collection.subscriptionEnabled && syncing.has(collection.accountId)),
	);
};

/**
 * One of the caller's collections that a person may write events into. A
 * subscribed collection holds what its feed holds: an edit made here would be
 * overwritten by the next refresh, so it is refused rather than accepted and
 * silently lost. A connected one takes an edit while the provider lets the
 * person make it and the calendar is on.
 */
export const findWritableCalendarFor = async (
	deps: CalendarDeps,
	accountConfigId: string,
	calendarId: string,
	/** Dropping a change writes nothing at the provider, so it needs no right to. */
	{ alsoReadOnly = false } = {},
): Promise<CalendarOutcome<CalendarCollectionItem>> => {
	const found = await findCalendarFor(deps, accountConfigId, calendarId);
	if (!found.ok) return found;
	if (found.value.componentSet === CalendarComponentSet.VtodoOnly) {
		return refuseCalendar(
			"NotAnEventCalendar",
			`"${found.value.displayName}" holds tasks, so an event cannot be written into it`,
		);
	}
	if (found.value.source === CalendarSource.Subscribed) {
		return refuseCalendar(
			"ReadOnlyCalendar",
			`"${found.value.displayName}" is subscribed to a feed and is read-only — change the event where the feed comes from`,
		);
	}
	if (!isConnected(found.value)) return found;
	if (found.value.readOnly && !alsoReadOnly) {
		return refuseCalendar(
			"ReadOnlyCalendar",
			`you can look at "${found.value.displayName}", but not change it`,
		);
	}
	const accounts = await deps.accounts.listAllByAccountConfig(accountConfigId);
	const [turnedOn] = turnedOnOf(accounts, [found.value]);
	if (!turnedOn) {
		return refuseCalendar(
			"ReadOnlyCalendar",
			`"${found.value.displayName}" is turned off — turn it on to change its events`,
		);
	}
	return found;
};

/**
 * A collection's timezone is what every floating time in it is read in, so a
 * name this server cannot resolve is not a cosmetic setting — it silently moves
 * every all-day and unzoned event in the calendar. A Windows zone name, which
 * is what a client that has not normalised its input sends, is refused here
 * rather than stored and quietly read as UTC.
 */
export const readCollectionTimezone = (
	timezone: string | undefined,
): CalendarOutcome<string> => {
	if (timezone === undefined || timezone === "") return { ok: true, value: "" };
	if (!isResolvableZone(timezone)) {
		return refuseCalendar(
			"UnknownTimeZone",
			`"${timezone}" is not a time zone this server can resolve — use an IANA name such as "Europe/Amsterdam"`,
		);
	}
	return { ok: true, value: timezone };
};

/**
 * Creates a collection subscribed to a feed. The feed is read before anything
 * is written, so an address that cannot be fetched leaves no empty calendar
 * behind; its events then land through the one write path, in the same unit as
 * the collection itself.
 */
const createSubscribedCalendarFor = async (
	deps: CalendarDeps,
	accountConfigId: string,
	input: CreateCalendarInput & { subscriptionUrl: string },
	collection: { urlSegment: string; timezone: string },
	fetcher: CalendarFeedFetcher,
	now: number,
	maxFeedBytes?: number,
): Promise<CalendarOutcome<CalendarCollectionItem>> => {
	const url = readSubscriptionUrl(input.subscriptionUrl);
	if (!url.ok) return url;

	const feed = await readCalendarFeed(url.value, fetcher, maxFeedBytes);
	if (!feed.ok) {
		const message = `the calendar was not created: ${feed.reason}`;
		const { maxMegabytes } = feed;
		return maxMegabytes === undefined
			? refuseCalendar("SubscriptionUnreachable", message)
			: refuseCalendar("SubscriptionTooLarge", message, { maxMegabytes });
	}

	const { repos } = deps.calendarStore;
	const made = await repos.calendarCollection.createExclusive({
		accountConfigId,
		urlSegment: collection.urlSegment,
		displayName: input.displayName,
		color: input.color,
		timezone: collection.timezone,
		source: CalendarSource.Subscribed,
		subscriptionUrl: url.value,
		subscriptionEnabled: true,
	});
	if (!made) {
		return refuseCalendar(
			"UrlSegmentTaken",
			`"${collection.urlSegment}" already addresses a calendar on this account — pick another`,
		);
	}
	// A separate step from the create: a collection the feed write never
	// reached is enabled and never checked, so the next refresh fills it from
	// the same feed. A refresh that meets this write halfway may take it over, and
	// then stores the rest.
	await writeCalendarFeed(deps.calendarStore, made, feed.value, now);
	return {
		ok: true,
		value: await repos.calendarCollection.get(accountConfigId, made.calendarId),
	};
};

export const createCalendarFor = async (
	deps: CalendarDeps,
	accountConfigId: string,
	input: CreateCalendarInput,
	fetcher: CalendarFeedFetcher = fetch,
	now: number = Date.now(),
	maxFeedBytes?: number,
): Promise<CalendarOutcome<CalendarCollectionItem>> => {
	const urlSegment = normalizeCalendarUrlSegment(input.urlSegment);
	if (urlSegment === "") {
		return refuseCalendar(
			"InvalidUrlSegment",
			"a calendar needs a url segment to be addressed by",
		);
	}

	const timezone = readCollectionTimezone(input.timezone);
	if (!timezone.ok) return timezone;

	await ensureAccountConfig(deps.accountConfig, accountConfigId);
	const { subscriptionUrl } = input;
	if (subscriptionUrl !== undefined) {
		return createSubscribedCalendarFor(
			deps,
			accountConfigId,
			{ ...input, subscriptionUrl },
			{ urlSegment, timezone: timezone.value },
			fetcher,
			now,
			maxFeedBytes,
		);
	}

	// The write decides, not a prior read: two creates of one segment arriving
	// together would both find it free, and the loser would silently be handed
	// the winner's calendar to write into.
	const created =
		await deps.calendarStore.repos.calendarCollection.createExclusive({
			accountConfigId,
			urlSegment,
			displayName: input.displayName,
			color: input.color,
			timezone: timezone.value,
			source: CalendarSource.UserCreated,
		});
	if (!created) {
		return refuseCalendar(
			"UrlSegmentTaken",
			`"${urlSegment}" already addresses a calendar on this account — pick another`,
		);
	}
	return { ok: true, value: created };
};

/**
 * Removes a collection with everything in it, in one unit.
 *
 * The default collection stays: it is where an accepted invitation and a first
 * event land, and an account config with no calendar has nowhere to put one. A
 * connected one stays while its account does.
 */
export const deleteCalendarFor = async (
	deps: CalendarDeps,
	accountConfigId: string,
	calendarId: string,
): Promise<CalendarOutcome<null>> => {
	const collection = await findCalendarFor(deps, accountConfigId, calendarId);
	if (!collection.ok) return collection;
	if (collection.value.source === CalendarSource.Default) {
		return refuseCalendar(
			"DefaultCalendarUndeletable",
			`"${DEFAULT_CALENDAR_URL_SEGMENT}" is the calendar this account files events into and cannot be removed`,
		);
	}

	if (collection.value.source === CalendarSource.Connected) {
		return refuseCalendar(
			"ConnectedCalendar",
			`"${collection.value.displayName}" is a calendar of a connected account and cannot be removed — turn it off instead`,
		);
	}

	await deps.calendarStore.commit([
		{ kind: "DeleteCollection", accountConfigId, calendarId },
	]);
	return { ok: true, value: null };
};

/**
 * Reduce a PATCH body to the fields a collection update may set. `urlSegment`
 * is deliberately absent: it is the collection's identity and the path a client
 * has bookmarked, so moving it is making a different calendar.
 */
export const pickCalendarUpdate = (
	body: Partial<UpdateCalendarInput>,
): UpdateCalendarCollectionInput => {
	const patch: UpdateCalendarCollectionInput = {};
	if (Object.hasOwn(body, "displayName")) patch.displayName = body.displayName;
	if (Object.hasOwn(body, "color")) patch.color = body.color;
	if (Object.hasOwn(body, "timezone")) patch.timezone = body.timezone;
	if (Object.hasOwn(body, "subscriptionEnabled")) {
		patch.subscriptionEnabled = body.subscriptionEnabled;
	}
	return patch;
};

/**
 * Applies a collection patch, rewriting what the collection's timezone decides.
 *
 * The timezone is not a label. Every floating and all-day time in the
 * collection is read in it, so changing it moves every occurrence row those
 * resources produced — and a row left at the old zone is an event drawn hours
 * from where the calendar now says it is. Each resource is therefore written
 * again from its own stored bytes, which re-projects and re-expands it and
 * bumps the collection's sequence so a syncing client sees the change. The
 * rewrites are one commit. An event that is refused in the new zone keeps the
 * rows of the old one.
 */
export const updateCalendarFor = async (
	deps: CalendarDeps,
	accountConfigId: string,
	calendarId: string,
	body: Partial<UpdateCalendarInput>,
): Promise<CalendarOutcome<CalendarCollectionItem>> => {
	const current = await findCalendarFor(deps, accountConfigId, calendarId);
	if (!current.ok) return current;

	const patch = pickCalendarUpdate(body);
	if (
		patch.subscriptionEnabled !== undefined &&
		current.value.source !== CalendarSource.Subscribed &&
		current.value.source !== CalendarSource.Connected
	) {
		return refuseCalendar(
			"NotSubscribed",
			`"${current.value.displayName}" is not subscribed to a feed, so there is no refresh to turn on or off`,
		);
	}
	if (patch.timezone !== undefined) {
		const timezone = readCollectionTimezone(patch.timezone);
		if (!timezone.ok) return timezone;
		patch.timezone = timezone.value;
	}
	// The next refresh reads the feed in full, whether it changed or not. The
	// cursor of a connected calendar is its provider's, and stays.
	if (
		patch.subscriptionEnabled !== undefined &&
		current.value.source === CalendarSource.Subscribed
	) {
		patch.syncCursor = "";
	}
	const rezone =
		patch.timezone !== undefined && patch.timezone !== current.value.timezone;
	if (rezone && isConnected(current.value)) {
		return refuseCalendar(
			"ConnectedCalendar",
			`"${current.value.displayName}" is a calendar of a connected account, so its time zone is the one its provider gives it`,
		);
	}

	const { repos } = deps.calendarStore;
	const rewrites: CalendarWrite[] = [];
	if (rezone) {
		const zone = { timezone: patch.timezone ?? current.value.timezone };
		const work = new CalendarWork(CALENDAR_WORK);
		for (const object of await repos.calendarObject.listByCalendar(
			calendarId,
		)) {
			const rewritten = await prepareCalendarObject(
				zone,
				{
					accountConfigId,
					calendarId,
					resourceName: object.resourceName,
					icalData: object.icalData,
				},
				new CalendarWork(undefined, work),
			);
			if (work.isSpent) {
				return refuseCalendar(
					"CalendarTooLarge",
					`the events in "${current.value.displayName}" take too long to work out in another time zone`,
				);
			}
			if (!rewritten.ok) continue;
			rewrites.push({
				...rewritten.value,
				kind: "ReprojectObject",
				readEtag: object.etag,
			});
		}
	}
	await deps.calendarStore.commit([
		{ kind: "UpdateCollection", accountConfigId, calendarId, patch },
		...rewrites,
	]);
	return {
		ok: true,
		value: await repos.calendarCollection.get(accountConfigId, calendarId),
	};
};

export const CalendarOperations = {
	CalendarOperations_listCalendars: async (_context, ctx: HandlerContext) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const deps = calendarDepsOf(ctx.client);
		const items = await listCalendarsFor(deps, accountConfigId);
		return { items: items.map(toCalendarResponse) };
	},

	CalendarOperations_createCalendar: async (context, ctx: HandlerContext) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const input = context.request.requestBody as CreateCalendarInput;
		const deps = calendarDepsOf(ctx.client);

		const created = await createCalendarFor(
			deps,
			accountConfigId,
			input,
			fetch,
			Date.now(),
			ctx.config.calendarFeedMaxBytes,
		);
		if (!created.ok) return badRequest(created.error);
		return toCalendarResponse(created.value);
	},

	CalendarOperations_refreshCalendars: async (
		_context,
		ctx: HandlerContext<"accountFanout" | "calendar">,
	) => {
		const requestedAt = Date.now();
		await requestCalendarRefresh(
			ctx.client,
			ctx.identity.accountConfigId,
			requestedAt,
		);
		return { statusCode: 202, body: { requestedAt } };
	},
} satisfies Record<
	CalendarOperationIds,
	OperationHandler<CalendarOperationIds, QueueName>
>;

export const CalendarDetailOperations: Record<
	CalendarCollectionDetailOperationIds,
	OperationHandler<CalendarDetailOperationIds, "calendar">
> = {
	CalendarDetailOperations_getCalendar: async (
		context,
		ctx: HandlerContext,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { calendarId } = context.request.params as { calendarId: string };
		const deps = calendarDepsOf(ctx.client);

		const found = await findCalendarFor(deps, accountConfigId, calendarId);
		if (!found.ok) return notFound(found.error.message);
		return toCalendarResponse(found.value);
	},

	CalendarDetailOperations_updateCalendar: async (
		context,
		ctx: HandlerContext<"calendar">,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { calendarId } = context.request.params as { calendarId: string };
		const body = context.request.requestBody as Partial<UpdateCalendarInput>;
		const deps = calendarDepsOf(ctx.client);

		const updated = await updateCalendarFor(
			deps,
			accountConfigId,
			calendarId,
			body,
		);
		if (!updated.ok) {
			return updated.error.code === "NotFound"
				? notFound(updated.error.message)
				: badRequest(updated.error);
		}
		if (body.subscriptionEnabled && isConnected(updated.value)) {
			await requestCalendarSync(ctx.client.queues.calendar, {
				accountId: updated.value.accountId,
				accountConfigId,
				calendarId,
				requestedAt: Date.now(),
			});
		}
		return toCalendarResponse(updated.value);
	},

	CalendarDetailOperations_deleteCalendar: async (
		context,
		ctx: HandlerContext,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { calendarId } = context.request.params as { calendarId: string };
		const deps = calendarDepsOf(ctx.client);

		const removed = await deleteCalendarFor(deps, accountConfigId, calendarId);
		if (!removed.ok) {
			return removed.error.code === "NotFound"
				? notFound(removed.error.message)
				: badRequest(removed.error);
		}
		return { statusCode: 204 };
	},
};
