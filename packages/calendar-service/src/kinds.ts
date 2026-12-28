import type { AccountItem, CalendarCollectionItem } from "@remit/data-ports";
import { AccountService, CalendarSource } from "@remit/domain-enums";
import type { ParsedCalendar } from "./parse.js";
import { calendarAddressOf, organizerOf } from "./participation.js";

type Calendar = CalendarCollectionItem;

/** What a person can do with a calendar itself, apart from its events. */
type CalendarStep = "Delete" | "Rezone" | "TurnOff" | "Share";

/** What sets one kind of calendar apart. Everything else is the same for all. */
export interface CalendarKind {
	/**
	 * The address that organizes its events and answers for the person. Null when
	 * their mail accounts do that.
	 */
	addressOf(calendar: Calendar): string | null;
	/** Off, it gets no news, so nobody should plan by it. */
	isOn(calendar: Calendar, accounts: readonly AccountItem[]): boolean;
	/** Why nobody can change its events, null when they can. */
	closedWhy(calendar: Calendar): string | null;
	/** Whether an invitation, an answer or a cancellation in a mail changes it. */
	takesMail: boolean;
	/** Whether an edit can be for this date and the ones that follow. */
	splitsSeries: boolean;
	/** Whether each date of a series has a guest list of its own. */
	guestsPerDate: boolean;
	/** Whether it is drawn last, so it never spends the share of the others. */
	drawnLast: boolean;
	refuses: Partial<Record<CalendarStep, { code: string; why: string }>>;
}

const own: CalendarKind = {
	addressOf: () => null,
	isOn: () => true,
	closedWhy: () => null,
	takesMail: true,
	splitsSeries: true,
	guestsPerDate: false,
	drawnLast: false,
	refuses: {
		TurnOff: {
			code: "NotSubscribed",
			why: "is not subscribed to a feed, so there is no refresh to turn on or off",
		},
	},
};

const byAddress: CalendarKind = {
	...own,
	closedWhy: () =>
		"is subscribed to a feed and is read-only — change the event where the feed comes from",
	takesMail: false,
	drawnLast: true,
	refuses: {},
};

const ofAccount = (why: string) => ({
	code: "ConnectedCalendar",
	why: `is a calendar of a connected account ${why}`,
});

const atProvider: CalendarKind = {
	addressOf: ({ remoteCalendarId }) => calendarAddressOf(remoteCalendarId),
	isOn: ({ accountId, subscriptionEnabled }, accounts) =>
		subscriptionEnabled &&
		accounts.some(
			(account) =>
				account.accountId === accountId &&
				account.syncedServices.includes(AccountService.Calendar),
		),
	closedWhy: ({ readOnly }) =>
		readOnly ? "can be looked at, but not changed" : null,
	takesMail: false,
	splitsSeries: false,
	guestsPerDate: true,
	drawnLast: false,
	refuses: {
		Delete: ofAccount("and cannot be removed — turn it off instead"),
		Rezone: ofAccount("and has the time zone that its provider gives it"),
		Share: ofAccount("and cannot have a feed address"),
	},
};

const KINDS: Record<Calendar["source"], CalendarKind> = {
	[CalendarSource.Default]: {
		...own,
		refuses: {
			...own.refuses,
			Delete: {
				code: "DefaultCalendarUndeletable",
				why: "is the calendar this account files events into and cannot be removed",
			},
		},
	},
	[CalendarSource.UserCreated]: own,
	[CalendarSource.MailDerived]: own,
	[CalendarSource.Subscribed]: byAddress,
	[CalendarSource.Connected]: atProvider,
};

export const kindOf = ({ source }: Pick<Calendar, "source">): CalendarKind =>
	KINDS[source];

/** The addresses that are the reader in a calendar. */
export const selfIn = (
	calendar: Calendar,
	self: ReadonlySet<string>,
): ReadonlySet<string> => {
	const address = kindOf(calendar).addressOf(calendar);
	return address === null ? self : new Set([address]);
};

/**
 * Whether an event sits in a calendar that organizes its own, and somebody else
 * organizes this one. It takes the person's answer, and a delete of one date or
 * of the whole event, and no other edit.
 */
export const organizedElsewhere = (
	calendar: Calendar,
	{ master }: Pick<ParsedCalendar, "master">,
): boolean => {
	const address = kindOf(calendar).addressOf(calendar);
	const organizer = organizerOf(master);
	return address !== null && organizer !== "" && organizer !== address;
};

type Organizer = Pick<AccountItem, "accountId" | "email" | "syncedServices">;

/**
 * Who can organize an event in this calendar and answer in it, and which of them
 * the person asked for. A calendar that does that itself can always send.
 */
export const organizersOf = (
	calendar: Calendar,
	accounts: readonly Organizer[],
	asked: string | undefined,
): { accounts: readonly Organizer[]; organizerAccountId?: string } => {
	const { accountId } = calendar;
	const email = kindOf(calendar).addressOf(calendar);
	if (email === null) {
		return {
			accounts,
			...(asked !== undefined && { organizerAccountId: asked }),
		};
	}
	const syncedServices = [AccountService.Mail];
	return {
		accounts: [{ accountId, email, syncedServices }],
		organizerAccountId: accountId,
	};
};
