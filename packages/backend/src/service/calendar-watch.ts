import type { CalendarCollectionItem } from "@remit/data-ports";
import { deriveCalendarWatchId } from "@remit/data-ports/id";
import type { SignInClient, WatchRequest } from "@remit/mail-oauth-service";
import { readSignedText, signText } from "../signed-text.js";
import {
	type CalendarSignIn,
	calendarSignInOf,
	requestCalendarSync,
} from "./calendar-refresh.js";
import type { RemitClient } from "./data-client.js";

type ReportedCalendar = Pick<
	CalendarCollectionItem,
	"accountConfigId" | "calendarId"
>;

const LABEL = "calendar-report-signing";

/**
 * What a provider sends along with each report, which proves that remit asked
 * for it. Short, because Google takes 256 characters at most.
 */
export const signReport = (
	{ accountConfigId, calendarId }: ReportedCalendar,
	{ clientSecret }: SignInClient,
): string => signText(LABEL, `${accountConfigId}.${calendarId}`, clientSecret);

/** The calendar that a report is about. Null when remit didn't sign the text. */
export const readReport = (
	signed: string,
	{ clientSecret }: SignInClient,
): ReportedCalendar | null => {
	const text = readSignedText(LABEL, signed, clientSecret);
	if (text === null) return null;
	const [accountConfigId = "", calendarId = ""] = text.split(".");
	return { accountConfigId, calendarId };
};

/**
 * What to ask a provider, so that it reports the changes in a calendar. Null on
 * a host that it can't call, because that takes an `https` address.
 */
export const watchRequestFor = (
	calendar: CalendarCollectionItem,
	{ provider, refreshTokenHash, client }: CalendarSignIn,
	now: number,
): WatchRequest | null => {
	if (!client) return null;
	// Beside `accounts/oauth/{provider}/callback`, wherever the host has the API.
	const address = new URL(
		`../../../calendar-notifications/${provider}`,
		client.redirectUri,
	);
	if (address.protocol !== "https:") return null;
	return {
		requestId: deriveCalendarWatchId(
			calendar.calendarId,
			refreshTokenHash,
			now,
		),
		address: address.href,
		signedText: signReport(calendar, client),
	};
};

/** Queues a read of a calendar that changed, unless it is gone or off. */
export const requestReportedCalendar = async (
	client: RemitClient<"calendar">,
	{ accountConfigId, calendarId }: ReportedCalendar,
	requestedAt: number,
): Promise<void> => {
	const calendar = (
		await client.calendarCollection.listByAccountConfig(accountConfigId)
	).find((one) => one.calendarId === calendarId);
	if (!calendar?.subscriptionEnabled) return;
	const { accountId } = calendar;
	const account = (
		await client.account.listAllByAccountConfig(accountConfigId)
	).find((one) => one.accountId === accountId);
	if (!account || !(await calendarSignInOf(account, client.providers))) return;
	await requestCalendarSync(client.queues.calendar, {
		accountId,
		accountConfigId,
		calendarId,
		requestedAt,
	});
};
