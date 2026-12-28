import type { AccountProvider } from "@remit/mail-oauth-service";
import type { CallMicrosoft } from "./call.js";

/**
 * A bit less than the 10,080 minutes that Microsoft allows, which count from its
 * own clock:
 * https://learn.microsoft.com/en-us/graph/api/resources/subscription#subscription-lifetime
 */
const LIFETIME_MS = 10_070 * 60_000;

/** https://learn.microsoft.com/en-us/graph/outlook-change-notifications-overview */
const EVENTS = "me/events";

type Reports = Pick<
	NonNullable<AccountProvider["calendar"]>,
	"reportsCover" | "watch" | "readNotification"
>;

interface Subscription {
	id: string;
	notificationUrl?: string;
	expirationDateTime: string;
}

const signedTextsOf = (body: string): string[] => {
	try {
		const { value } = JSON.parse(body) as { value: { clientState?: string }[] };
		return value.map(({ clientState }) => clientState ?? "");
	} catch {
		// Anybody can call the address. This isn't Microsoft's.
		return [""];
	}
};

/** https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks */
export const microsoftCalendarReports = ({
	call,
	pages,
}: CallMicrosoft): Reports => ({
	reportsCover: "Account",
	watch: async (token, _calendarId, { address, signedText }) => {
		const path = ["subscriptions"];
		for await (const { value } of pages<Subscription>(token, { path })) {
			for (const { id, notificationUrl } of value) {
				// Another server can use the same registration at Microsoft.
				if (notificationUrl !== address) continue;
				await call(token, { method: "DELETE", path: [...path, id] });
			}
		}
		const { expirationDateTime } = await call<Subscription>(token, {
			method: "POST",
			path,
			body: {
				changeType: "created,updated,deleted",
				notificationUrl: address,
				resource: EVENTS,
				expirationDateTime: new Date(Date.now() + LIFETIME_MS).toISOString(),
				clientState: signedText,
			},
		});
		return { until: Date.parse(expirationDateTime) };
	},
	readNotification: ({ query, body }) => {
		const answer = query.get("validationToken");
		return answer === null
			? { kind: "Reports", signedTexts: signedTextsOf(body) }
			: { kind: "AddressCheck", answer };
	},
});
