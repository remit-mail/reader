import type { AccountProvider } from "@remit/mail-oauth-service";
import { type CallGoogle, GoogleError } from "./call.js";

/** Google gives seven days unless it is asked for more, and can give less. */
const SECONDS_TO_ASK = 30 * 24 * 60 * 60;
/** How long before their end the reports are asked for again. */
const MARGIN_MS = 3 * 24 * 60 * 60 * 1000;

type Reports = Pick<
	NonNullable<AccountProvider["calendar"]>,
	"reportsCover" | "watch" | "readNotification"
>;

/** https://developers.google.com/workspace/calendar/api/guides/push */
export const googleCalendarReports = (callGoogle: CallGoogle): Reports => ({
	reportsCover: "Calendar",
	watch: async (token, calendarId, { requestId, address, signedText }) => {
		const channel = await callGoogle<{ expiration?: string }>(token, {
			method: "POST",
			path: ["calendars", calendarId, "events", "watch"],
			body: {
				id: requestId,
				type: "web_hook",
				address,
				token: signedText,
				params: { ttl: String(SECONDS_TO_ASK) },
			},
		}).catch((error: unknown) => {
			// Such as for a calendar of public holidays.
			const isWithoutReports =
				error instanceof GoogleError &&
				error.reason === "pushNotSupportedForRequestedResource";
			if (isWithoutReports) return null;
			throw error;
		});
		if (!channel) return null;
		if (!channel.expiration) {
			throw new Error("Google didn't say until when it reports changes");
		}
		return { askAgainAt: Number(channel.expiration) - MARGIN_MS };
	},
	// The first call only says that the reports have started.
	readNotification: ({ headers }) => ({
		kind: "Reports",
		reports:
			headers.get("x-goog-resource-state") === "sync"
				? []
				: [{ signedText: headers.get("x-goog-channel-token") ?? "" }],
	}),
});
