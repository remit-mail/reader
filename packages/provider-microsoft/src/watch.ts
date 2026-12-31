import type {
	AccountProvider,
	CalendarReport,
} from "@remit/mail-oauth-service";
import { type CallMicrosoft, MicrosoftError } from "./call.js";

/**
 * A bit less than the 10,080 minutes that Microsoft allows, which count from its
 * own clock:
 * https://learn.microsoft.com/en-us/graph/api/resources/subscription#subscription-lifetime
 */
const LIFETIME_MS = 10_070 * 60_000;

/**
 * The reports end with the access token that asked for them, which lasts 90
 * minutes at most. Microsoft warns before that, and then Remit renews the
 * request. So this only comes when no warning did.
 */
const ASK_AGAIN_MS = 2 * 60 * 60_000;

/** https://learn.microsoft.com/en-us/graph/outlook-change-notifications-overview */
const EVENTS = "me/events";

type Reports = Pick<
	NonNullable<AccountProvider["calendar"]>,
	"reportsCover" | "watch" | "readNotification"
>;

interface Subscription {
	id: string;
	notificationUrl?: string;
}

/** A change, or a word about the request itself, which has a `lifecycleEvent`. */
interface Reported {
	clientState?: string;
	subscriptionId?: string;
	lifecycleEvent?: string;
}

const reportsOf = (body: string): CalendarReport[] => {
	try {
		const { value } = JSON.parse(body) as { value: Reported[] };
		return value.map(({ clientState, subscriptionId, lifecycleEvent }) => ({
			signedText: clientState ?? "",
			watchId: subscriptionId,
			isEnding: lifecycleEvent === "reauthorizationRequired",
		}));
	} catch {
		// Anybody can call the address. This isn't Microsoft's.
		return [{ signedText: "" }];
	}
};

/** https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks */
export const microsoftCalendarReports = ({
	call,
	pages,
}: CallMicrosoft): Reports => ({
	reportsCover: "Account",
	watch: async (token, _calendarId, { address, signedText, renews }) => {
		const path = ["subscriptions"];
		const expirationDateTime = new Date(Date.now() + LIFETIME_MS).toISOString();
		const askAgainAt = Date.now() + ASK_AGAIN_MS;
		if (renews) {
			const isRenewed = await call(token, {
				method: "PATCH",
				path: [...path, renews],
				body: { expirationDateTime },
			})
				.then(() => true)
				.catch((error: unknown) => {
					// It is gone, so Microsoft gets a new one.
					if (error instanceof MicrosoftError && error.status === 404)
						return false;
					throw error;
				});
			if (isRenewed) return { askAgainAt };
		}
		for await (const { value } of pages<Subscription>(token, { path })) {
			for (const { id, notificationUrl } of value) {
				// Another server can use the same registration at Microsoft.
				if (notificationUrl !== address) continue;
				await call(token, { method: "DELETE", path: [...path, id] });
			}
		}
		await call(token, {
			method: "POST",
			path,
			body: {
				changeType: "created,updated,deleted",
				notificationUrl: address,
				lifecycleNotificationUrl: address,
				resource: EVENTS,
				expirationDateTime,
				clientState: signedText,
			},
		});
		return { askAgainAt };
	},
	readNotification: ({ query, body }) => {
		const answer = query.get("validationToken");
		return answer === null
			? { kind: "Reports", reports: reportsOf(body) }
			: { kind: "AddressCheck", answer };
	},
});
