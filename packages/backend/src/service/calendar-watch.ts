import { deriveCalendarWatchId } from "@remit/data-ports/id";
import type {
	CalendarReport,
	SignInClient,
	WatchRequest,
} from "@remit/mail-oauth-service";
import { readSignedText, signText } from "../signed-text.js";
import {
	type CalendarSignIn,
	calendarSignInOf,
	requestAccountCalendars,
	requestCalendarSync,
} from "./calendar-refresh.js";
import type { RemitClient } from "./data-client.js";

/** What a provider reports about: one calendar, or everything of an account. */
interface Reported {
	accountConfigId: string;
	/** Of the calendar or of the account, whatever the provider's reports cover. */
	id: string;
}

type Report = Reported & Omit<CalendarReport, "signedText">;

const LABEL = "calendar-report-signing";

/**
 * What a provider sends along with each report, which proves that remit asked
 * for it. Short, because Microsoft takes 128 characters at most.
 */
export const signReport = (
	{ accountConfigId, id }: Reported,
	{ clientSecret }: SignInClient,
): string => signText(LABEL, `${accountConfigId}.${id}`, clientSecret);

/** What a report is about. Null when remit didn't sign the text. */
const readReport = (
	signed: string,
	{ clientSecret }: SignInClient,
): Reported | null => {
	const text = readSignedText(LABEL, signed, clientSecret);
	if (text === null) return null;
	const [accountConfigId = "", id = ""] = text.split(".");
	return { accountConfigId, id };
};

/**
 * The reports whose text remit signed. Several about the same thing count as one,
 * but a change and a warning are two: only the change needs a read.
 */
export const readReports = (
	reports: readonly CalendarReport[],
	client: SignInClient,
): Report[] => {
	const once = new Map(
		reports.map((one) => [`${one.signedText} ${one.isEnding === true}`, one]),
	);
	return [...once.values()].flatMap(({ signedText, ...report }) => {
		const reported = readReport(signedText, client);
		return reported ? [{ ...reported, ...report }] : [];
	});
};

/**
 * What to ask a provider, so that it reports changes. Null on a host that it
 * can't call, because that takes an `https` address.
 */
export const watchRequestFor = (
	reported: Reported,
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
		requestId: deriveCalendarWatchId(reported.id, refreshTokenHash, now),
		address: address.href,
		signedText: signReport(reported, client),
	};
};

/**
 * Queues a read of a calendar that changed, unless it is gone or off. A report
 * about an account starts what a refresh of that account starts. When a report
 * only warns that they end, one job renews them and nothing is read.
 */
export const requestReportedCalendars = async (
	client: RemitClient<"calendar">,
	{ accountConfigId, id, watchId, isEnding }: Report,
	requestedAt: number,
): Promise<void> => {
	const calendars = (
		await client.calendarCollection.listByAccountConfig(accountConfigId)
	).filter((one) => [one.accountId, one.calendarId].includes(id));
	const [calendar] = calendars.filter((one) => one.subscriptionEnabled);
	if (!calendar) return;
	const { accountId, calendarId } = calendar;
	const account = (
		await client.account.listAllByAccountConfig(accountConfigId)
	).find((one) => one.accountId === accountId);
	if (!account || !(await calendarSignInOf(account, client.providers))) return;
	const { calendar: queue } = client.queues;
	const ofAccount = { accountId, accountConfigId };
	if (isEnding) {
		const renewal = { ...ofAccount, requestedAt, watchId, onlyRenews: true };
		await requestCalendarSync(queue, renewal);
		return;
	}
	if (id === accountId) {
		await requestAccountCalendars(
			queue,
			ofAccount,
			calendars,
			requestedAt,
			watchId,
		);
		return;
	}
	await requestCalendarSync(queue, { ...ofAccount, calendarId, requestedAt });
};
