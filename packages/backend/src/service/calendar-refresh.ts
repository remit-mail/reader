import { randomUUID } from "node:crypto";
import {
	askCalendarFeed,
	type CalendarFeedFetcher,
	type CalendarSubscriptionRefresh,
	downloadCalendarFeed,
	refreshCalendarSubscription,
	storeCalendarFeed,
} from "@remit/calendar-service";
import type {
	AccountItem,
	CalendarCollectionItem,
	CalendarRefreshEvent,
} from "@remit/data-ports";
import { linkedProviderOf } from "@remit/data-ports/account-sign-in";
import type { SyncCalendarEvent } from "@remit/data-ports/calendar-events";
import { AccountService, CalendarSource } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import type {
	AccountProvider,
	ProviderList,
	SignInClient,
} from "@remit/mail-oauth-service";
import { inTurn } from "@remit/mailbox-service/in-turn";
import pMap from "p-map";
import type { RemitClient } from "./data-client.js";
import type { CalendarQueue } from "./queues.js";

export interface CalendarReadOptions {
	fetcher?: CalendarFeedFetcher | undefined;
	/** How many feeds are downloaded before their turn to be stored, 4 unless the host says otherwise. */
	readsAtOnce?: number | undefined;
	/** The largest feed that is stored, 10 MB unless the host says otherwise. */
	maxFeedBytes?: number | undefined;
}

/**
 * How many feeds are asked side by side. A host may allow six connections that
 * wait for an answer, and storing a calendar takes one of them.
 */
const ASKED_AT_ONCE = 5;

/** This person's subscribed calendars that are on. */
const subscribedIn = (
	calendars: readonly CalendarCollectionItem[],
): CalendarCollectionItem[] =>
	calendars.filter(
		({ source, subscriptionEnabled }) =>
			source === CalendarSource.Subscribed && subscriptionEnabled,
	);

/** The calendars among these that came with an account's sign-in. */
export const connectedTo = (
	accountId: string,
	calendars: readonly CalendarCollectionItem[],
): CalendarCollectionItem[] =>
	calendars.filter(
		(calendar) =>
			calendar.source === CalendarSource.Connected &&
			calendar.accountId === accountId,
	);

/**
 * The accounts whose calendars somebody can look at. One without any calendar is
 * among them, because the read that should have brought them may have failed.
 */
const calendarAccountsOf = async (
	client: RemitClient<never>,
	accountConfigId: string,
	calendars: readonly CalendarCollectionItem[],
): Promise<string[]> => {
	const accounts = await client.account.listAllByAccountConfig(accountConfigId);
	const found: string[] = [];
	for (const account of accounts) {
		const { accountId } = account;
		const held = connectedTo(accountId, calendars);
		if (held.length > 0 && !held.some((one) => one.subscriptionEnabled)) {
			continue;
		}
		if (await calendarSignInOf(account, client.providers)) {
			found.push(accountId);
		}
	}
	return found;
};

/**
 * Queues a read of one connected calendar, or of an account's list of calendars
 * and then of each that is new. The calendar was read for this request once its
 * `subscriptionCheckedAt` is at or past `requestedAt`.
 */
export const requestCalendarSync = (
	queue: CalendarQueue,
	{
		requestedAt,
		...calendar
	}: Pick<SyncCalendarEvent, "accountId" | "accountConfigId" | "calendarId"> & {
		requestedAt: number;
	},
): Promise<void> =>
	queue.send({
		body: {
			type: "SYNC_CALENDAR",
			eventId: randomUUID(),
			timestamp: requestedAt,
			...calendar,
		},
	});

/**
 * Queues a read of an account's list of calendars and, beside it, of each that is
 * on. So a list that can't be read holds up no calendar that was read before, and
 * each of those says for itself what is wrong. The job for the list queues the
 * others, because two first reads of one calendar would stop each other.
 */
export const requestAccountCalendars = async (
	queue: CalendarQueue,
	{
		accountId,
		accountConfigId,
	}: Pick<AccountItem, "accountId" | "accountConfigId">,
	calendars: readonly CalendarCollectionItem[],
	requestedAt: number,
): Promise<void> => {
	const ofAccount = { accountId, accountConfigId, requestedAt };
	await requestCalendarSync(queue, ofAccount);
	for (const calendar of connectedTo(accountId, calendars)) {
		const { calendarId, subscriptionEnabled, syncCursor } = calendar;
		if (!subscriptionEnabled || syncCursor === "") continue;
		await requestCalendarSync(queue, { ...ofAccount, calendarId });
	}
};

export interface CalendarSignIn {
	provider: string;
	/** What people call the provider. */
	name: string;
	refreshTokenHash: string;
	/** See `Account.oauthTokenUpdatedAt`. */
	signedInAt: number | undefined;
	calendar: NonNullable<AccountProvider["calendar"]>;
	/** Absent when the host has none, or can't read it. */
	client: SignInClient | undefined;
}

/** The sign-in that brings the calendars of an account, when it has one that is on. */
export const calendarSignInOf = async (
	account: AccountItem,
	providers: ProviderList,
): Promise<CalendarSignIn | undefined> => {
	const provider = linkedProviderOf(account);
	const {
		oauthRefreshTokenHash: refreshTokenHash,
		oauthTokenUpdatedAt: signedInAt,
	} = account;
	if (account.deletedAt || !provider || !refreshTokenHash) return undefined;
	if (!account.syncedServices.includes(AccountService.Calendar)) {
		return undefined;
	}
	const listed = (await providers()).find(
		(entry) => entry.provider.key === provider,
	);
	if (!listed?.provider.calendar) return undefined;
	const { name, calendar } = listed.provider;
	const { client } = listed;
	return { provider, name, refreshTokenHash, signedInAt, calendar, client };
};

/** Queues a read of this person's subscribed and connected calendars that are on. */
export const requestCalendarRefresh = async (
	client: RemitClient<"accountFanout" | "calendar">,
	accountConfigId: string,
	requestedAt: number,
): Promise<void> => {
	const calendars =
		await client.calendarCollection.listByAccountConfig(accountConfigId);
	if (subscribedIn(calendars).length > 0) {
		await client.queues.accountFanout.send({
			body: { type: "CalendarRefresh", accountConfigId, requestedAt },
		});
	}
	const accountIds = await calendarAccountsOf(
		client,
		accountConfigId,
		calendars,
	);
	for (const accountId of accountIds) {
		await requestAccountCalendars(
			client.queues.calendar,
			{ accountId, accountConfigId },
			calendars,
			requestedAt,
		);
	}
};

/**
 * Reads every subscribed calendar of one person that wasn't read since the
 * event was queued. A redelivery so reads only what the delivery before it could
 * not store. The feeds are asked side by side, `ASKED_AT_ONCE` of them, and
 * stored in turn, so one that hangs holds up no other. A feed that answers while
 * `readsAtOnce` others are waiting for their turn is asked again in its own. If it
 * hangs then, the feeds behind it wait until its download times out.
 *
 * A feed that can't be read is no fault: its reason is on the calendar. A
 * calendar that can't be stored is one, and is thrown once the others are done.
 *
 * The log and the errors name the calendar and never the address, which for a
 * Google secret address is the whole credential, nor anything a feed says,
 * because a feed can repeat its address.
 */
export const runCalendarRefresh = async (
	client: Pick<RemitClient, "calendarCollection" | "calendarStore">,
	{ accountConfigId, requestedAt }: CalendarRefreshEvent,
	log: Logger,
	{ fetcher = fetch, readsAtOnce = 4, maxFeedBytes }: CalendarReadOptions = {},
): Promise<void> => {
	const waiting = subscribedIn(
		await client.calendarCollection.listByAccountConfig(accountConfigId),
	).filter((collection) => collection.subscriptionCheckedAt < requestedAt);
	// The caller waits for a read at or past `requestedAt`, which came from
	// another clock that may run ahead of this one.
	const now = Math.max(Date.now(), requestedAt);
	const faults: Error[] = [];
	const turns = new Map<string, Promise<unknown>>();
	let downloads = 0;
	const refreshOf = async (
		calendar: CalendarCollectionItem,
	): Promise<CalendarSubscriptionRefresh> => {
		const answer = await askCalendarFeed(calendar.subscriptionUrl, fetcher);
		if (answer.ok && downloads >= readsAtOnce) {
			await answer.value.body?.cancel();
			return inTurn(turns, "store", () =>
				refreshCalendarSubscription(
					client.calendarStore,
					calendar,
					now,
					fetcher,
					maxFeedBytes,
				),
			);
		}
		downloads += 1;
		const fetched = await downloadCalendarFeed(answer, maxFeedBytes);
		return inTurn(turns, "store", () =>
			storeCalendarFeed(
				client.calendarStore,
				calendar,
				fetched,
				now,
				maxFeedBytes,
			),
		).finally(() => {
			downloads -= 1;
		});
	};
	const read = async (calendar: CalendarCollectionItem): Promise<void> => {
		const refresh = await refreshOf(calendar);
		if (!refresh.ok) {
			log.warn(
				{ calendarId: calendar.calendarId, reason: refresh.reason },
				"Subscribed calendar could not be read",
			);
		}
	};
	await pMap(
		waiting,
		(calendar) =>
			read(calendar).catch((error: unknown) => {
				faults.push(
					new Error(`Calendar ${calendar.calendarId} could not be stored`, {
						cause: error,
					}),
				);
			}),
		{ concurrency: ASKED_AT_ONCE },
	);
	if (faults.length > 0) {
		throw new AggregateError(
			faults,
			`${faults.length} of ${waiting.length} subscribed calendars could not be stored`,
		);
	}
};
