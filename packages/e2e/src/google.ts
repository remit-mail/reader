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

export const google = connectFakeGoogle(googleOrigin ?? "");

/** What `GOOGLE_OAUTH_REDIRECT_URI` puts in front of the app's own paths. */
const PUBLIC_ORIGIN = "https://remit.test";

/** Somebody new at Google, whose changes the stand-in reports to the app. */
export const addGoogleAccount = async (label: string): Promise<string> => {
	const email = `${label}-${Date.now()}@remit.test`;
	await google.addAccount({ email, timeZone: "Europe/Amsterdam" });
	await google.routeReports(PUBLIC_ORIGIN, baseUrl);
	return email;
};

/**
 * Signs in at Google with their calendar, as a browser does: over Google's page
 * and back to the app with the cookie of the start. Answers where the app sends
 * the browser last.
 */
export const signInAtGoogle = async (
	api: ApiClient,
	email: string,
): Promise<URLSearchParams> => {
	const start = await api.request("POST", "/accounts/oauth/google/start", {
		email,
		services: ["Calendar"],
	});
	const { authorizationUrl } = (await start.json()) as {
		authorizationUrl: string;
	};
	const consented = await fetch(authorizationUrl, { redirect: "manual" });
	const back = new URL(consented.headers.get("location") ?? "");
	const finished = await fetch(`${baseUrl}${back.pathname}${back.search}`, {
		redirect: "manual",
		headers: {
			cookie: start.headers
				.getSetCookie()
				.map((cookie) => cookie.split(";")[0])
				.join("; "),
		},
	});
	return new URL(finished.headers.get("location") ?? "").searchParams;
};

/**
 * Lets Google answer at once again, and removes the accounts that signed in
 * there. The user is the one that the other specs share.
 */
export const leaveGoogle = async (api: ApiClient): Promise<void> => {
	await google.slowDown(0);
	for (const { accountId, signIn } of (await api.getConfig()).accounts) {
		if (signIn?.provider === "google") await api.deleteAccount(accountId);
	}
};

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
