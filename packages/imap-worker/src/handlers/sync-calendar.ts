import { pushCalendarChange } from "@remit/backend/calendar-change-push";
import { requestCalendarSync } from "@remit/backend/calendar-refresh";
import type { AccountItem, CalendarCollectionItem } from "@remit/data-ports";
import { linkedProviderOf } from "@remit/data-ports/account-sign-in";
import type { SyncCalendarEvent } from "@remit/data-ports/calendar-events";
import {
	AccountService,
	CalendarChangeState,
	CalendarColor,
	CalendarSource,
} from "@remit/domain-enums";
import {
	type AccountProvider,
	providerByKey,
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

interface CalendarSignIn {
	calendar: NonNullable<AccountProvider["calendar"]>;
	token: () => Promise<string>;
}

/** The sign-in that reads the calendars of an account, unless it has none or it is off. */
const calendarSignInOf = async (
	account: AccountItem,
	{ client, oauth, providers }: ProcessContext,
): Promise<CalendarSignIn | null> => {
	const { accountId, oauthRefreshTokenHash: refreshTokenHash } = account;
	const key = linkedProviderOf(account);
	if (!account.syncedServices.includes(AccountService.Calendar)) return null;
	if (!key || !refreshTokenHash) return null;
	const { provider } = await providerByKey(providers, key);
	if (!provider.calendar) return null;
	return {
		calendar: provider.calendar,
		token: () =>
			resolveAccessToken(
				accountId,
				AccountService.Calendar,
				{ provider: key, refreshTokenHash },
				buildLifecycleDeps(client.secrets, client.account, oauth),
			),
	};
};

const connectedCalendarsOf = async (
	{ calendarCollection }: ProcessContext["client"],
	{ accountConfigId, accountId }: SyncCalendarEvent,
): Promise<CalendarCollectionItem[]> =>
	(await calendarCollection.listByAccountConfig(accountConfigId)).filter(
		(calendar) =>
			calendar.source === CalendarSource.Connected &&
			calendar.accountId === accountId,
	);

const openChangesOf = (
	{ calendarStore }: ProcessContext["client"],
	{ accountConfigId, accountId }: SyncCalendarEvent,
) => calendarStore.repos.calendarChange.list(accountConfigId, accountId);

/**
 * Makes the account hold the calendars that the provider lists. The name and
 * the colour of a calendar that is there stay, because the person can change
 * them in remit.
 */
const storeCalendarList = async (
	event: SyncCalendarEvent,
	listed: readonly RemoteCalendar[],
	client: ProcessContext["client"],
): Promise<void> => {
	const { accountConfigId, accountId } = event;
	const { calendarStore } = client;
	const held = await connectedCalendarsOf(client, event);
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

/** Reads the list of calendars, and queues a read of each one that is on. */
const syncCalendarList = async (
	event: SyncCalendarEvent,
	{ client, queues }: ProcessContext,
	{ calendar: provider, token }: CalendarSignIn,
): Promise<void> => {
	try {
		const listed = await provider.listCalendars(await token());
		await storeCalendarList(event, listed, client);
	} finally {
		// Also when the list can't be read: each calendar then says what is wrong.
		for (const calendar of await connectedCalendarsOf(client, event)) {
			if (!calendar.subscriptionEnabled) continue;
			await requestCalendarSync(queues.mailboxes, {
				accountId: event.accountId,
				accountConfigId: event.accountConfigId,
				calendarId: calendar.calendarId,
				requestedAt: event.timestamp,
			});
		}
	}
};

/** Queues every pending change of a calendar again, because its job can be lost. */
const queuePendingChanges = async (
	event: SyncCalendarEvent,
	{ client, queues, log }: ProcessContext,
): Promise<void> => {
	const push = pushCalendarChange(queues.messageManagement, log);
	for (const change of await openChangesOf(client, event)) {
		if (change.calendarId !== event.calendarId) continue;
		if (change.state === CalendarChangeState.Pending) await push(change);
	}
};

const syncOneCalendar = async (
	event: SyncCalendarEvent,
	ctx: ProcessContext,
	{ calendar: provider, token }: CalendarSignIn,
): Promise<void> => {
	const findEnabled = async (): Promise<CalendarCollectionItem | undefined> =>
		(await connectedCalendarsOf(ctx.client, event)).find(
			(calendar) =>
				calendar.calendarId === event.calendarId &&
				calendar.subscriptionEnabled,
		);

	let calendar = await findEnabled();
	if (calendar) await queuePendingChanges(event, ctx);
	while (calendar) {
		const { remoteCalendarId } = calendar;
		const outcome = await readConnectedCalendar(
			{
				store: ctx.client.calendarStore,
				async *changesSince(cursor) {
					yield* provider.readChanges(await token(), remoteCalendarId, cursor);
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
	const { accountId, calendarId } = event;
	const account = await ctx.client.account.get(accountId);
	if (isAccountDeleted(account, ctx.log)) return;
	const signIn = await calendarSignInOf(account, ctx);
	if (!signIn) return;
	const sync = calendarId ? syncOneCalendar : syncCalendarList;
	await sync(event, ctx, signIn).catch((error: unknown) => {
		const hasEnded =
			error instanceof RefreshTokenError &&
			error.error.kind === "reauth-required";
		if (!hasEnded) throw error;
		// Only the person can sign in again, so another try gives the same.
		ctx.log.warn(
			{ accountId, calendarId, errorCode: error.error.code },
			"The sign-in that reads this calendar has ended",
		);
	});
};
