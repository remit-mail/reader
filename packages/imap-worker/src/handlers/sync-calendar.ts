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
import { CalendarChangeState, CalendarColor } from "@remit/domain-enums";
import type { RemoteCalendar } from "@remit/mail-oauth-service";
import { isAccountDeleted } from "../account-check.js";
import { readConnectedCalendar } from "../calendar-read.js";
import { withCalendarToken } from "../calendar-token.js";
import type { ProcessContext } from "../context.js";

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

const pendingChangesOf = async (
	{ calendarStore }: ProcessContext["client"],
	{ accountConfigId, accountId }: SyncCalendarEvent,
) =>
	(
		await calendarStore.repos.calendarChange.list(accountConfigId, accountId)
	).filter(({ state }) => state === CalendarChangeState.Pending);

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
		(await pendingChangesOf(client, event)).map((change) => change.calendarId),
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

/** A job has given up on a change by then, unless it was lost. */
const JOB_IS_LOST_MS = 10 * 60 * 1000;

/** Queues the pending changes of a calendar again whose job was lost. */
const queuePendingChanges = async (
	event: SyncCalendarEvent,
	{ client }: ProcessContext,
): Promise<void> => {
	const push = pushCalendarChange(client.queues.calendar);
	for (const change of await pendingChangesOf(client, event)) {
		if (change.calendarId !== event.calendarId) continue;
		if (change.updatedAt > Date.now() - JOB_IS_LOST_MS) continue;
		const { changeId } = change.attempt ?? change;
		await push({ ...change, changeId });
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
	const given = await token();
	const watched = await signIn.calendar
		.watch(given, remoteCalendarId, request)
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
		const { remoteCalendarId, syncCursor } = calendar;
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
	const { client, log } = ctx;
	const sync = event.calendarId ? syncOneCalendar : syncCalendarList;
	await withCalendarToken(event.accountId, ctx, async (tokenOf) => {
		const account = await client.account.get(event.accountId);
		if (isAccountDeleted(account, log)) return;
		const signIn = await calendarSignInOf(account, client.providers);
		if (signIn) await sync(event, ctx, signIn, () => tokenOf(signIn));
	});
};
