import { pushCalendarChange } from "@remit/backend/calendar-change-push";
import {
	type CalendarSignIn,
	calendarSignInOf,
	connectedTo,
	requestCalendarSync,
} from "@remit/backend/calendar-refresh";
import { watchRequestFor } from "@remit/backend/calendar-watch";
import type { CalendarCollectionItem } from "@remit/data-ports";
import type { SyncCalendarEvent } from "@remit/data-ports/calendar-events";
import {
	AccountService,
	CalendarChangeState,
	CalendarColor,
} from "@remit/domain-enums";
import {
	RefreshTokenError,
	type RemoteCalendar,
} from "@remit/mail-oauth-service";
import { resolveAccessToken } from "@remit/mailbox-service/account-credentials";
import { isAccountDeleted } from "../account-check.js";
import { readConnectedCalendar } from "../calendar-read.js";
import type { ProcessContext } from "../context.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";

const NAME_MAX_LENGTH = 140;
const COLORS = Object.values(CalendarColor);
const ASK_AGAIN_MS = 3 * 24 * 60 * 60 * 1000;

const connectedCalendarsOf = async (
	{ calendarCollection }: ProcessContext["client"],
	{ accountConfigId, accountId }: SyncCalendarEvent,
): Promise<CalendarCollectionItem[]> =>
	connectedTo(
		accountId,
		await calendarCollection.listByAccountConfig(accountConfigId),
	);

const openChangesOf = (
	{ calendarStore }: ProcessContext["client"],
	{ accountConfigId, accountId }: SyncCalendarEvent,
) => calendarStore.repos.calendarChange.list(accountConfigId, accountId);

/**
 * Makes the account hold the calendars that the provider lists, where `held` is
 * what it held before the provider was asked. The name and the colour of a
 * calendar that is there stay, because the person can change them in remit.
 */
const storeCalendarList = async (
	event: SyncCalendarEvent,
	held: readonly CalendarCollectionItem[],
	listed: readonly RemoteCalendar[],
	client: ProcessContext["client"],
): Promise<void> => {
	const { accountConfigId, accountId } = event;
	const { calendarStore } = client;
	for (const [index, remote] of listed.entries()) {
		const { calendarId: remoteCalendarId, timezone, readOnly } = remote;
		const calendar = held.find(
			(one) => one.remoteCalendarId === remoteCalendarId,
		);
		if (!calendar) {
			await calendarStore.commit([
				{
					kind: "ConnectCalendar",
					calendar: {
						accountConfigId,
						accountId,
						remoteCalendarId,
						displayName: (remote.name || remoteCalendarId).slice(
							0,
							NAME_MAX_LENGTH,
						),
						color: COLORS[index % COLORS.length] ?? CalendarColor.Cal1,
						timezone,
						readOnly,
						subscriptionEnabled: remote.selected,
					},
				},
			]);
			continue;
		}
		const isRezoned = calendar.timezone !== timezone;
		if (!isRezoned && calendar.readOnly === readOnly) continue;
		const { calendarId } = calendar;
		await calendarStore.commit([
			{ kind: "RequireConnectedCalendar", calendar },
			{
				kind: "UpdateCollection",
				accountConfigId,
				calendarId,
				patch: { timezone, readOnly },
			},
			// Every whole day starts at another moment then.
			...(isRezoned
				? [{ kind: "EmptySyncCursor", accountConfigId, calendarId } as const]
				: []),
		]);
	}

	const isListed = new Set(listed.map((remote) => remote.calendarId));
	const withChanges = new Set(
		(await openChangesOf(client, event)).map((change) => change.calendarId),
	);
	for (const calendar of held) {
		const { calendarId, remoteCalendarId } = calendar;
		if (isListed.has(remoteCalendarId) || withChanges.has(calendarId)) continue;
		await calendarStore.commit([
			{ kind: "RequireConnectedCalendar", calendar, withoutChanges: true },
			{ kind: "DeleteCollection", accountConfigId, calendarId },
		]);
	}
};

/**
 * Reads the list of calendars, and queues a read of each one that has to be read
 * in full, such as a new one. Whoever asked for the list asked for the others.
 */
const syncCalendarList = async (
	event: SyncCalendarEvent,
	{ client }: ProcessContext,
	{ calendar: provider }: CalendarSignIn,
	token: () => Promise<string>,
): Promise<void> => {
	const { accountConfigId, accountId, timestamp: requestedAt } = event;
	const held = await connectedCalendarsOf(client, event);
	const listed = await provider.listCalendars(await token());
	await storeCalendarList(event, held, listed, client);
	for (const calendar of await connectedCalendarsOf(client, event)) {
		const { calendarId, subscriptionEnabled, syncCursor } = calendar;
		if (!subscriptionEnabled || syncCursor !== "") continue;
		await requestCalendarSync(client.queues.calendar, {
			accountId,
			accountConfigId,
			calendarId,
			requestedAt,
		});
	}
};

/** Queues every pending change of a calendar again, because its job can be lost. */
const queuePendingChanges = async (
	event: SyncCalendarEvent,
	{ client }: ProcessContext,
): Promise<void> => {
	const push = pushCalendarChange(client.queues.calendar);
	for (const change of await openChangesOf(client, event)) {
		if (change.calendarId !== event.calendarId) continue;
		if (change.state === CalendarChangeState.Pending) await push(change);
	}
};

/**
 * Asks the provider to report the changes in a calendar, unless it does so for
 * some days to come. Somebody who looks at the calendar gets them without
 * reports too, so a refusal stops no read. The next read asks again.
 */
const askForReports = async (
	calendar: CalendarCollectionItem,
	{ client, log }: ProcessContext,
	signIn: CalendarSignIn,
	token: () => Promise<string>,
): Promise<void> => {
	const { accountConfigId, calendarId, remoteCalendarId } = calendar;
	const now = Date.now();
	if (calendar.watchedUntil - now >= ASK_AGAIN_MS) return;
	const request = watchRequestFor(calendar, signIn, now);
	if (!request) return;
	const watched = await token()
		.then((given) => signIn.calendar.watch(given, remoteCalendarId, request))
		.catch((error: unknown) => {
			log.warn(
				{ calendarId, error },
				"The provider doesn't report changes in this calendar",
			);
			return null;
		});
	if (!watched) return;
	const { refreshTokenHash } = signIn;
	await client.calendarStore.commit([
		{ kind: "RequireConnectedCalendar", calendar, refreshTokenHash },
		{
			kind: "UpdateCollection",
			accountConfigId,
			calendarId,
			patch: { watchedUntil: watched.until },
		},
	]);
};

const syncOneCalendar = async (
	event: SyncCalendarEvent,
	ctx: ProcessContext,
	signIn: CalendarSignIn,
	token: () => Promise<string>,
): Promise<void> => {
	const findEnabled = async (): Promise<CalendarCollectionItem | undefined> =>
		(await connectedCalendarsOf(ctx.client, event)).find(
			(calendar) =>
				calendar.calendarId === event.calendarId &&
				calendar.subscriptionEnabled,
		);

	let calendar = await findEnabled();
	if (calendar) {
		await queuePendingChanges(event, ctx);
		// Before the read, so no change falls between the two.
		await askForReports(calendar, ctx, signIn, token);
	}
	while (calendar) {
		const { remoteCalendarId } = calendar;
		const outcome = await readConnectedCalendar(
			{
				store: ctx.client.calendarStore,
				async *changesSince(cursor) {
					yield* signIn.calendar.readChanges(
						await token(),
						remoteCalendarId,
						cursor,
					);
				},
				log: ctx.log,
				// Whoever asked waits for a read at or past that moment, which came
				// from another clock that may run ahead of this one.
				now: Math.max(Date.now(), event.timestamp),
			},
			calendar,
		);
		if (outcome === "Done") return;
		calendar = await findEnabled();
	}
};

/** Whether a call for a token found that the person has to sign in again. */
export const hasSignInEnded = (error: unknown): error is RefreshTokenError =>
	error instanceof RefreshTokenError && error.error.kind === "reauth-required";

/**
 * Brings the changes at an account's provider in. It never writes there.
 *
 * A read that is overtaken or that fails rejects, so the queue offers it again
 * and it starts from what is stored by then.
 */
export const syncCalendar = async (
	event: SyncCalendarEvent,
	ctx: ProcessContext,
): Promise<void> => {
	const { accountId, calendarId } = event;
	const account = await ctx.client.account.get(accountId);
	if (isAccountDeleted(account, ctx.log)) return;
	const { client, oauth } = ctx;
	const signIn = await calendarSignInOf(account, client.providers);
	if (!signIn) return;
	const token = () =>
		resolveAccessToken(
			accountId,
			AccountService.Calendar,
			signIn,
			buildLifecycleDeps(client.secrets, client.account, oauth),
		);
	const sync = calendarId ? syncOneCalendar : syncCalendarList;
	await sync(event, ctx, signIn, token).catch((error: unknown) => {
		if (!hasSignInEnded(error)) throw error;
		// Only the person can sign in again, so another try gives the same.
		ctx.log.warn(
			{ accountId, calendarId, errorCode: error.error.code },
			"The sign-in that reads this calendar has ended",
		);
	});
};
