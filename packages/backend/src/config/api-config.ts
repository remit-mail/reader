import type { CalendarFeedFetcher } from "@remit/calendar-service";
import type { ProviderList } from "@remit/mail-oauth-service";

export type Switch = "Enabled" | "Disabled";

export type AuthConfig =
	| {
			mode: "BetterAuthJwt";
			contentSigningSecret: string;
			signIn: Switch;
			selfSignUp: Switch;
	  }
	| { mode: "GatewayAuthorizer" };

export type ResponseValidation = "Log" | "Skip";

export type SelfUpdate = "Enabled" | "Disabled";

export interface ApiConfig {
	auth: AuthConfig;
	corsAllowedOrigins: readonly string[];
	publicOrigin: string;
	contentDeliveryDomain: string;
	/** The providers a person can sign in with, and the ones only known here. */
	providers: ProviderList;
	selfUpdate: SelfUpdate;
	updateControlDir: string;
	commit: string;
	responseValidation: ResponseValidation;
	/**
	 * The memory one request may take to turn the text of a message into an
	 * answer. A text that needs more is refused with a 422.
	 */
	textMemoryBytes: number;
	/**
	 * The largest calendar feed a person can subscribe to, 10 MB unless the host
	 * says otherwise. A larger one is refused, and the answer says why.
	 */
	calendarFeedMaxBytes?: number;
	/** What a calendar feed is fetched with, `fetch` unless the host says otherwise. */
	calendarFeedFetch?: CalendarFeedFetcher;
}
