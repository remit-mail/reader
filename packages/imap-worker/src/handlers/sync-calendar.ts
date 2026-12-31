import {
	type CalendarSignIn,
	calendarSignInOf,
	connectedTo,
	requestCalendarSync,
} from "@remit/backend/calendar-refresh";
import { watchRequestFor } from "@remit/backend/calendar-watch";
import { calendarAddressOf } from "@remit/calendar-service";
import type { CalendarCollectionItem } from "@remit/data-ports";
import type { SyncCalendarEvent } from "@remit/data-ports/calendar-events";
import { CalendarChangeState, CalendarColor } from "@remit/domain-enums";
import {
	AccessTokenRefusedError,
	type RemoteCalendar,
} from "@remit/mail-oauth-service";
import { LOST_AFTER_MILLIS } from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import { readConnectedCalendar } from "../calendar-read.js";
import { putChangeBack } from "../calendar-send.js";
import { withCalendarToken } from "../calendar-token.js";
import type { ProcessContext } from "../context.js";

const NAME_MAX_LENGTH = 140;
const COLORS = Object.values(CalendarColor);
const DAY_MS = 24 * 60 * 60 * 1000;

/** An access token. A `fresh` one is new, and not one that remit kept. */
type Token = (fresh?: boolean) => Promise<string>;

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
		const remoteAddress = calendarAddressOf(remote.address);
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
						remoteAddress,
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
		// Then every whole day starts at another moment, or the person's own line is
		// another one.
		const readsDifferently =
			calendar.timezone !== timezone ||
			calendar.remoteAddress !== remoteAddress;
		if (!readsDifferently && calendar.readOnly === readOnly) continue;
		const { calendarId } = calendar;
		await calendarStore.commit([
			{ kind: "RequireConnectedCalendar", calendar },
			{
				kind: "UpdateCollection",
				accountConfigId,
				calendarId,
				patch: { timezone, remoteAddress, readOnly },
			},
			...(readsDifferently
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
	ctx: ProcessContext,
	signIn: CalendarSignIn,
	token: Token,
): Promise<void> => {
	const { client } = ctx;
	const { calendar: provider } = signIn;
	const { accountConfigId, accountId, timestamp: requestedAt } = event;
	const held = await connectedCalendarsOf(client, event);
	const listed = await provider.listCalendars(await token());
	await storeCalendarList(event, held, listed, client);
	const connected = await connectedCalendarsOf(client, event);
	if (provider.reportsCover === "Account") {
		const reported = { accountConfigId, id: accountId };
		await askForReports(connected, "", reported, event, ctx, signIn, token);
	}
	for (const calendar of connected) {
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

/** Puts the pending changes of a calendar back whose job was lost. */
const putLostChangesBack = async (
	event: SyncCalendarEvent,
	{ client }: ProcessContext,
): Promise<void> => {
	for (const change of await pendingChangesOf(client, event)) {
		if (change.calendarId !== event.calendarId) continue;
		if (change.updatedAt > Date.now() - LOST_AFTER_MILLIS) continue;
		await putChangeBack(client, change);
	}
};

/**
 * Asks the provider once to report the changes in these calendars, when the
 * moment for that has come or the provider warned. All of them keep the next
 * one: what the provider says, or a day after a refusal. Somebody who looks at a
 * calendar gets the changes without reports too, so a refusal stops no read.
 *
 * A report renews the request that it came from. When that fails, the job fails:
 * nobody has to be looking, so the queue tries again.
 */
const askForReports = async (
	calendars: readonly CalendarCollectionItem[],
	remoteCalendarId: string,
	reported: { accountConfigId: string; id: string },
	{ watchId: renews, onlyRenews = false }: SyncCalendarEvent,
	{ client, log }: ProcessContext,
	signIn: CalendarSignIn,
	token: Token,
): Promise<void> => {
	const { accountConfigId } = reported;
	const now = Date.now();
	if (!onlyRenews && calendars.some((one) => one.watchedUntil > now)) return;
	const request = watchRequestFor(reported, signIn, now);
	if (!request) return;
	const isRenewal = onlyRenews || renews !== undefined;
	// A new token, because the reports can end with the one that asked for them.
	const watched = await signIn.calendar
		.watch(await token(true), remoteCalendarId, { ...request, renews })
		.catch((error: unknown) => {
			if (error instanceof AccessTokenRefusedError || isRenewal) throw error;
			log.warn(
				{ ...reported, error },
				"The provider doesn't report changes here",
			);
			return null;
		});
	const watchedUntil = watched ? watched.askAgainAt : now + DAY_MS;
	const { signedInAt } = signIn;
	await client.calendarStore.commit(
		calendars.flatMap((calendar) => [
			{ kind: "RequireConnectedCalendar", calendar, signedInAt } as const,
			{
				kind: "UpdateCollection",
				accountConfigId,
				calendarId: calendar.calendarId,
				patch: { watchedUntil },
			} as const,
		]),
	);
	if (isRenewal) log.info(reported, "Renewed the reports of changes");
};

/** Nothing changed at the provider, so this reads nothing. */
const renewReports = async (
	event: SyncCalendarEvent,
	ctx: ProcessContext,
	signIn: CalendarSignIn,
	token: Token,
): Promise<void> => {
	const { accountConfigId, accountId } = event;
	const connected = await connectedCalendarsOf(ctx.client, event);
	const reported = { accountConfigId, id: accountId };
	await askForReports(connected, "", reported, event, ctx, signIn, token);
};

const syncOneCalendar = async (
	event: SyncCalendarEvent,
	ctx: ProcessContext,
	signIn: CalendarSignIn,
	token: Token,
): Promise<void> => {
	const findEnabled = async (): Promise<CalendarCollectionItem | undefined> =>
		(await connectedCalendarsOf(ctx.client, event)).find(
			(calendar) =>
				calendar.calendarId === event.calendarId &&
				calendar.subscriptionEnabled,
		);

	let calendar = await findEnabled();
	if (calendar) {
		await putLostChangesBack(event, ctx);
		// Before the read, so no change falls between the two.
		if (signIn.calendar.reportsCover === "Calendar") {
			const { accountConfigId, calendarId, remoteCalendarId } = calendar;
			const reported = { accountConfigId, id: calendarId };
			await askForReports(
				[calendar],
				remoteCalendarId,
				reported,
				event,
				ctx,
				signIn,
				token,
			);
		}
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
	const sync = event.onlyRenews
		? renewReports
		: event.calendarId
			? syncOneCalendar
			: syncCalendarList;
	await withCalendarToken(event.accountId, ctx, async (tokenOf) => {
		const account = await client.account.get(event.accountId);
		if (isAccountDeleted(account, log)) return;
		const signIn = await calendarSignInOf(account, client.providers);
		if (!signIn) return;
		await sync(event, ctx, signIn, (fresh) => tokenOf(signIn, fresh));
	});
};
