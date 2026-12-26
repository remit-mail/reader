import { AccessTokenRefusedError } from "@remit/mail-oauth-service";

export const GOOGLE_CALENDAR_API = "https://www.googleapis.com/calendar/v3";

const TIMEOUT_MS = 30_000;

/** Google answered, and the answer isn't a yes. */
export class GoogleError extends Error {
	constructor(
		readonly status: number,
		/** Google's own word for it, such as `rateLimitExceeded`. */
		readonly reason: string,
		/** What Google says about it. */
		readonly explanation: string,
	) {
		super(`Google answered ${status} ${reason}: ${explanation}`);
	}
}

export interface GoogleRequest {
	method?: "GET" | "POST" | "PUT" | "PATCH";
	/** The steps after the address of the API, not encoded. */
	path: string[];
	query?: Record<string, string>;
	body?: object;
	/** The request does nothing when the event has another version. */
	ifMatch?: string;
}

/**
 * One call to Google's Calendar API. Throws an `AccessTokenRefusedError` when
 * Google doesn't take the token, and a `GoogleError` for another refusal. It
 * throws something else when there is no answer: then nobody knows if it did its
 * work.
 */
export type CallGoogle = <T>(
	token: string,
	request: GoogleRequest,
) => Promise<T>;

interface GoogleRefusal {
	error?: { message?: string; errors?: { reason?: string }[] };
}

export const googleCaller =
	(api: string = GOOGLE_CALENDAR_API): CallGoogle =>
	async <T>(
		token: string,
		{ method = "GET", path, query, body, ifMatch }: GoogleRequest,
	) => {
		const url = new URL(`${api}/${path.map(encodeURIComponent).join("/")}`);
		url.search = new URLSearchParams(query).toString();
		const response = await fetch(url, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				...(body && { "content-type": "application/json" }),
				...(ifMatch !== undefined && { "if-match": ifMatch }),
			},
			body: body && JSON.stringify(body),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		const text = await response.text();
		if (response.ok) return (text ? JSON.parse(text) : undefined) as T;
		// A server on the way can refuse with a page instead of JSON.
		const isJson = response.headers.get("content-type")?.includes("json");
		const { error }: GoogleRefusal = isJson ? JSON.parse(text) : {};
		const reason = error?.errors?.[0]?.reason ?? "";
		const explanation = error?.message ?? "";
		if (response.status === 401) {
			throw new AccessTokenRefusedError(`Google said: ${explanation}`);
		}
		throw new GoogleError(response.status, reason, explanation);
	};
