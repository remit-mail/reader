import { createHmac, timingSafeEqual } from "node:crypto";
import type { CalendarCollectionItem } from "@remit/data-ports";
import { deriveCalendarWatchId } from "@remit/data-ports/id";
import type { SignInClient, WatchRequest } from "@remit/mail-oauth-service";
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

const signatureOf = (signed: string, { clientSecret }: SignInClient): Buffer =>
	createHmac("sha256", `calendar-report-signing:${clientSecret}`)
		.update(signed)
		.digest();

/**
 * What a provider sends along with each report, which proves that remit asked
 * for it. Short, because Google takes 256 characters at most.
 */
export const signReport = (
	{ accountConfigId, calendarId }: ReportedCalendar,
	client: SignInClient,
): string => {
	const signed = `${accountConfigId}.${calendarId}`;
	return `${signed}.${signatureOf(signed, client).toString("base64url")}`;
};

/** The calendar that a report is about. Null when remit didn't sign the text. */
export const readReport = (
	text: string,
	client: SignInClient,
): ReportedCalendar | null => {
	const [accountConfigId = "", calendarId = ""] = text.split(".");
	const reported = { accountConfigId, calendarId };
	const given = Buffer.from(text);
	const right = Buffer.from(signReport(reported, client));
	const isSigned =
		given.length === right.length && timingSafeEqual(given, right);
	return isSigned ? reported : null;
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
