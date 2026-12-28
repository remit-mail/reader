/**
 * The stand-in for Google that the source-built lane runs, and a person who
 * signs in there. Its driver is the one thing the suite takes from another
 * package: it is no part of the app, and it needs only `fetch`.
 */
import {
	connectFakeGoogle,
	type SeenRequest,
} from "../../fake-google/src/client.js";
import type { ApiClient } from "./api.js";
import { baseUrl, googleOrigin } from "./env.js";
import { PUBLIC_ORIGIN, signInAtProvider } from "./sign-in-at-provider.js";

export const google = connectFakeGoogle(googleOrigin ?? "");

/** Somebody new at Google, whose changes the stand-in reports to the app. */
export const addGoogleAccount = async (label: string): Promise<string> => {
	const email = `${label}-${Date.now()}@remit.test`;
	await google.addAccount({ email, timeZone: "Europe/Amsterdam" });
	await google.routeReports(PUBLIC_ORIGIN, baseUrl);
	return email;
};

/** Signs in at Google with their calendar. Answers where the app sends the browser last. */
export const signInAtGoogle = (
	api: ApiClient,
	email: string,
): Promise<URLSearchParams> =>
	signInAtProvider(api, "google", email, ["Calendar"]);

const eventsPath = (email: string) =>
	`/calendar/v3/calendars/${encodeURIComponent(email)}/events`;

/** What the app asked for about the events of this person's own calendar. */
export const eventRequests = async (email: string): Promise<SeenRequest[]> =>
	(await google.requests()).filter(({ path }) =>
		path.startsWith(eventsPath(email)),
	);

/** The writes among them, each with the event it went to. */
export const eventWrites = async (
	email: string,
): Promise<{ method: string; eventId: string; status: unknown }[]> =>
	(await eventRequests(email))
		.map(({ method, path, status }) => ({
			method,
			eventId: path.slice(eventsPath(email).length + 1).split("?")[0],
			status,
		}))
		.filter(({ method, eventId }) => method !== "GET" && eventId !== "watch");

/** The events that Google has, by their title. */
export const titlesAtGoogle = async (email: string): Promise<string[]> => {
	const response = await fetch(`${googleOrigin}${eventsPath(email)}`, {
		headers: { authorization: `Bearer ${await google.accessToken(email)}` },
	});
	const { items } = (await response.json()) as { items: { summary: string }[] };
	return items.map(({ summary }) => summary).sort();
};
