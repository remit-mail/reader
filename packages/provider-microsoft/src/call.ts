import { setTimeout as wait } from "node:timers/promises";
import { AccessTokenRefusedError } from "@remit/mail-oauth-service";

export const GRAPH_API = "https://graph.microsoft.com/v1.0";

const TIMEOUT_MS = 30_000;

/**
 * How long one read waits for its turn in all. A longer wait isn't about a busy
 * moment, and the other jobs of a self-hosted server stand behind this one.
 */
const MAX_WAIT_SECONDS = 120;
/** When Microsoft doesn't say how long to wait. */
const DEFAULT_WAIT_SECONDS = 10;

/** Microsoft answered, and the answer isn't a yes. */
export class MicrosoftError extends Error {
	constructor(
		readonly status: number,
		/** Microsoft's own word for it, such as `ErrorItemNotFound`. */
		readonly code: string,
		message: string,
	) {
		super(`Microsoft answered ${status} ${code}: ${message}`);
	}
}

export interface MicrosoftRequest {
	method?: "GET" | "POST" | "PATCH" | "DELETE";
	/** The steps after the address of the API, not encoded. */
	path: string[];
	query?: Record<string, string>;
	body?: object;
}

export interface Page<T> {
	value: T[];
	"@odata.count"?: number;
	"@odata.nextLink"?: string;
}

interface MicrosoftRefusal {
	error?: { code?: string; message?: string };
}

/**
 * Calls Microsoft Graph. Throws an `AccessTokenRefusedError` when Microsoft
 * doesn't take the token, and a `MicrosoftError` for another refusal. It throws
 * something else when there is no answer: then nobody knows if it did its work.
 */
export const microsoftCaller = (api: string = GRAPH_API) => {
	const send = async <T>(
		token: string,
		url: string,
		{ method = "GET", body }: Pick<MicrosoftRequest, "method" | "body"> = {},
	): Promise<T> => {
		const ask = () =>
			fetch(url, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					// Otherwise a description is HTML.
					prefer: 'outlook.body-content-type="text"',
					...(body && { "content-type": "application/json" }),
				},
				body: body && JSON.stringify(body),
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
		let response = await ask();
		// Microsoft takes four requests at a time for a mailbox, and a host can read
		// several calendars at once. Only a read asks again, never a change. The pause
		// grows, because Microsoft also counts what it refuses:
		// https://learn.microsoft.com/en-us/graph/throttling
		let left = MAX_WAIT_SECONDS;
		for (
			let least = 1;
			method === "GET" && response.status === 429;
			least *= 1.5
		) {
			const asked =
				Number(response.headers.get("retry-after")) || DEFAULT_WAIT_SECONDS;
			const seconds = Math.max(asked, least);
			left -= seconds;
			if (left < 0) break;
			await response.body?.cancel();
			await wait(seconds * 1000);
			response = await ask();
		}
		const text = await response.text();
		if (response.ok) return (text ? JSON.parse(text) : undefined) as T;
		// A server on the way can refuse with a page instead of JSON.
		const isJson = response.headers.get("content-type")?.includes("json");
		const { error }: MicrosoftRefusal = isJson ? JSON.parse(text) : {};
		const { code = "", message = "" } = error ?? {};
		if (response.status === 401) {
			throw new AccessTokenRefusedError(`Microsoft said: ${code}`);
		}
		throw new MicrosoftError(response.status, code, message);
	};

	const call = <T>(
		token: string,
		{ path, query, ...request }: MicrosoftRequest,
	): Promise<T> => {
		const url = new URL(`${api}/${path.map(encodeURIComponent).join("/")}`);
		url.search = new URLSearchParams(query).toString().replaceAll("+", "%20");
		return send(token, url.href, request);
	};

	async function* pages<T>(
		token: string,
		request: MicrosoftRequest,
	): AsyncGenerator<Page<T>> {
		let page = await call<Page<T>>(token, request);
		yield page;
		while (page["@odata.nextLink"]) {
			page = await send<Page<T>>(token, page["@odata.nextLink"]);
			yield page;
		}
	}

	return { call, pages };
};

export type CallMicrosoft = ReturnType<typeof microsoftCaller>;
