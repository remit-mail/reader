/**
 * The stand-in for Microsoft that the source-built lane runs, and a person who
 * has a mailbox there. Its driver comes from another package, as in `google.ts`.
 */
import { connectFakeMicrosoft } from "../../fake-microsoft/src/client.js";
import type { ApiClient } from "./api.js";
import { baseUrl, microsoftOrigin } from "./env.js";
import { PUBLIC_ORIGIN, signInAtProvider } from "./sign-in-at-provider.js";

export const microsoft = connectFakeMicrosoft(microsoftOrigin ?? "");

/** Somebody new at Microsoft. Their mailbox is on the Dovecot of the suite. */
export const addMicrosoftAccount = async (label: string): Promise<string> => {
	const email = `${label}-${Date.now()}@remit.test`;
	await microsoft.addAccount({ email });
	await microsoft.routeReports(PUBLIC_ORIGIN, baseUrl);
	return email;
};

/** Signs in at Microsoft. Answers where the app sends the browser last. */
export const signInAtMicrosoft = (
	api: ApiClient,
	email: string,
	services: string[],
): Promise<URLSearchParams> =>
	signInAtProvider(api, "microsoft", email, services);

/** The events that Outlook has in the main calendar, by their title. */
export const titlesInOutlook = async (email: string): Promise<string[]> =>
	(await microsoft.events({ account: email }))
		.map(({ subject }) => subject ?? "")
		.sort();
