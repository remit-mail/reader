import { after } from "node:test";
import { type RunningFakeGoogle, startFakeGoogle } from "./index.js";
import type { GoogleEvent } from "./types.js";

export const PERSON = "ada@example.com";
export const GUEST = "guest@example.org";
export const PERMISSIONS = [
	"openid",
	"email",
	"https://www.googleapis.com/auth/calendar.calendarlist.readonly",
	"https://www.googleapis.com/auth/calendar.events",
];
export const CALLBACK = "https://remit.example/callback";
export const NOON = {
	start: { dateTime: "2026-03-02T12:00:00Z" },
	end: { dateTime: "2026-03-02T13:00:00Z" },
};
export const WEEKLY = {
	summary: "Weekly",
	start: { dateTime: "2026-03-23T09:00:00", timeZone: "Europe/Amsterdam" },
	end: { dateTime: "2026-03-23T10:00:00", timeZone: "Europe/Amsterdam" },
	recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
};

export const started = async (
	options?: Parameters<typeof startFakeGoogle>[0],
): Promise<RunningFakeGoogle> => {
	const google = await startFakeGoogle(options);
	after(() => google.close());
	return google;
};

/** Opens the sign-in page and returns where Google sends the browser. */
export const askSignIn = async (
	google: RunningFakeGoogle,
	parameters: Record<string, string> = {},
): Promise<URLSearchParams> => {
	const query = new URLSearchParams({
		client_id: google.client.id,
		redirect_uri: CALLBACK,
		response_type: "code",
		scope: PERMISSIONS.join(" "),
		access_type: "offline",
		prompt: "consent",
		state: "signed",
		...parameters,
	});
	const response = await fetch(`${google.origin}/o/oauth2/v2/auth?${query}`, {
		redirect: "manual",
	});
	const location = response.headers.get("location");
	if (location === null) throw new Error(await response.text());
	return new URL(location).searchParams;
};

export const askToken = async (
	google: RunningFakeGoogle,
	form: Record<string, string>,
) => {
	const response = await fetch(`${google.origin}/token`, {
		method: "POST",
		body: new URLSearchParams({
			client_id: google.client.id,
			client_secret: google.client.secret,
			...form,
		}),
	});
	return {
		status: response.status,
		body: (await response.json()) as Record<string, string>,
	};
};

export const redeem = (google: RunningFakeGoogle, code: string | null) =>
	askToken(google, {
		grant_type: "authorization_code",
		code: code ?? "",
		redirect_uri: CALLBACK,
	});

export interface Page {
	items: GoogleEvent[];
	nextPageToken?: string;
	nextSyncToken?: string;
}

export interface Answered<T> {
	status: number;
	body: T;
}

/** Calls the Calendar API with a token. */
export const apiWith =
	(google: RunningFakeGoogle, token?: string) =>
	async <T = GoogleEvent>(
		method: string,
		path: string,
		body?: object,
		headers: Record<string, string> = {},
	): Promise<Answered<T>> => {
		const response = await fetch(`${google.origin}/calendar/v3${path}`, {
			method,
			headers: { authorization: `Bearer ${token}`, ...headers },
			...(body && { body: JSON.stringify(body) }),
		});
		const text = await response.text();
		return {
			status: response.status,
			body: (text ? JSON.parse(text) : undefined) as T,
		};
	};

/** A stand-in with one person who gave every permission. */
export const signedIn = async () => {
	const google = await started();
	await google.addAccount({ email: PERSON });
	const { body } = await redeem(google, (await askSignIn(google)).get("code"));
	return { google, api: apiWith(google, body.access_token), tokens: body };
};
