import { isIP } from "node:net";
import { logger } from "@remit/logger";
import { AddressRefused } from "./address-refused.js";
import { withPartition } from "./partition.js";

export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 10;
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];
const TRANSIENT_STATUSES = [408, 429, 500, 502, 503, 504];
const USER_AGENT = "Remit-Image-Proxy/1.0";

/**
 * How a host fetches. It must refuse an address inside its own network as it
 * connects, with `AddressRefused` where it can tell.
 */
export type ImageFetch = (url: URL, init: RequestInit) => Promise<Response>;

type ImageRefusalReason =
	| "Scheme"
	| "Port"
	| "Credentials"
	| "Hostname"
	| "Address"
	| "TooManyRedirects"
	| "Upstream"
	| "MediaType"
	| "TooLarge";

class Refusal extends Error {
	constructor(
		readonly reason: ImageRefusalReason,
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

const answer = (
	status: number,
	code: string,
	message: string,
	headers: Record<string, string> = {},
): Response =>
	Response.json(
		{ code, message },
		{ status, headers: { "Cache-Control": "no-store", ...headers } },
	);

// The reason only: a host, a URL or an upstream error can identify the email.
const logRefusal = (reason: ImageRefusalReason): void =>
	logger.warn({ event: "image.refused", reason }, "external image refused");

const destination = (value: string): URL => {
	const url = URL.parse(value);
	if (!url) throw new Refusal("Hostname", 400, "Provide an absolute image URL");
	if (!["http:", "https:"].includes(url.protocol))
		throw new Refusal("Scheme", 403, "Scheme refused");
	if (url.port && url.port !== "80" && url.port !== "443")
		throw new Refusal("Port", 403, "Port refused");
	if (url.username || url.password)
		throw new Refusal("Credentials", 403, "URL credentials refused");
	const host = url.hostname.replace(/\.$/, "");
	if (
		isIP(host.replace(/^\[|\]$/g, "")) ||
		!host.includes(".") ||
		/(^|\.)(localhost|local|internal|invalid|test|example|onion)$/.test(host) ||
		host.endsWith(".home.arpa") ||
		!host
			.split(".")
			.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
	)
		throw new Refusal("Hostname", 403, "Hostname refused");
	url.hostname = host;
	url.hash = "";
	return url;
};

// `fetch` never follows a redirect itself: each step passes `destination` first.
const followToImage = async (
	url: URL,
	signal: AbortSignal,
	fetch: ImageFetch,
): Promise<Response> => {
	let step = url;
	for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
		const response = await fetch(step, {
			method: "GET",
			redirect: "manual",
			signal,
			headers: { "User-Agent": USER_AGENT, Accept: "image/*" },
			cache: "no-store",
		});
		if (!REDIRECT_STATUSES.includes(response.status)) return response;
		await response.body?.cancel().catch(() => undefined);
		const location = response.headers.get("Location");
		const next = location === null ? null : URL.parse(location, step.href);
		if (!next) throw new Refusal("Upstream", 502, "Image upstream refused");
		step = destination(next.href);
	}
	throw new Refusal("TooManyRedirects", 403, "Too many image redirects");
};

// Pull one chunk at a time: no whole-image buffer and no unchecked Content-Length.
const limitedBody = (
	body: ReadableStream<Uint8Array>,
	abort: AbortController,
	timer: ReturnType<typeof setTimeout>,
): ReadableStream<Uint8Array> => {
	const reader = body.getReader();
	let bytes = 0;
	let cancelled = false;
	const cancelUpstream = () => {
		void reader.cancel().catch(() => undefined);
	};
	abort.signal.addEventListener("abort", cancelUpstream, { once: true });
	const cleanup = () => {
		clearTimeout(timer);
		abort.signal.removeEventListener("abort", cancelUpstream);
	};
	const fail = async (
		controller: ReadableStreamDefaultController<Uint8Array>,
		reason: ImageRefusalReason,
	) => {
		logRefusal(reason);
		cleanup();
		abort.abort();
		await reader.cancel().catch(() => undefined);
		controller.error(new Error("Image stream refused or interrupted"));
	};
	return new ReadableStream({
		async pull(controller) {
			const chunk = await reader.read().catch(() => undefined);
			if (cancelled) return;
			if (!chunk || abort.signal.aborted) return fail(controller, "Upstream");
			if (chunk.done) {
				cleanup();
				controller.close();
				return;
			}
			bytes += chunk.value.byteLength;
			if (bytes > IMAGE_MAX_BYTES) return fail(controller, "TooLarge");
			controller.enqueue(chunk.value);
		},
		async cancel() {
			cancelled = true;
			cleanup();
			abort.abort();
			await reader.cancel().catch(() => undefined);
		},
	});
};

const loadImage = async (url: URL, fetch: ImageFetch): Promise<Response> => {
	const abort = new AbortController();
	const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
	const image = async (): Promise<Response> => {
		const upstream = await followToImage(url, abort.signal, fetch);
		if (TRANSIENT_STATUSES.includes(upstream.status))
			throw new Error("Transient upstream failure");
		if (upstream.status !== 200 || !upstream.body)
			throw new Refusal("Upstream", 502, "Image upstream refused");
		const [type = ""] = (upstream.headers.get("Content-Type") ?? "").split(";");
		const mime = type.trim().toLowerCase();
		if (!/^image\/[a-z0-9!#$&^_.+-]+$/.test(mime) || mime === "image/svg+xml")
			throw new Refusal("MediaType", 415, "Image MIME refused");
		if (Number(upstream.headers.get("Content-Length")) > IMAGE_MAX_BYTES)
			throw new Refusal("TooLarge", 413, "Image exceeds size limit");
		return new Response(limitedBody(upstream.body, abort, timer), {
			headers: {
				"Content-Type": mime,
				"Cache-Control": "private, max-age=3600",
				"X-Content-Type-Options": "nosniff",
				"Content-Security-Policy": "sandbox; default-src 'none'",
			},
		});
	};
	return image().catch((error: unknown) => {
		clearTimeout(timer);
		abort.abort();
		throw error;
	});
};

const loadWithRetries = async (
	address: string,
	fetch: ImageFetch,
): Promise<Response> => {
	const url = destination(address);
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		if (attempt > 1)
			await new Promise((resolve) =>
				setTimeout(resolve, 100 * 2 ** (attempt - 2)),
			);
		const image = await loadImage(url, fetch).catch((error: unknown) => {
			if (error instanceof Refusal) throw error;
			if (error instanceof AddressRefused)
				throw new Refusal("Address", 403, "Address refused");
			// A fetch error can hold the whole address: never log it.
			logger.warn({ attempt }, "external image attempt failed");
			return undefined;
		});
		if (image) return image;
	}
	logRefusal("Upstream");
	return answer(
		502,
		"ImageUnavailable",
		`Image unavailable after ${MAX_ATTEMPTS} attempts`,
	);
};

/**
 * The picture whose address is the body of `request`. The address stays out of
 * the path and the query, because those end up in access logs.
 */
export const serveImageProxy = async (
	request: Request,
	partitionKey: string,
	fetch: ImageFetch,
): Promise<Response> => {
	if (request.method !== "POST")
		return answer(405, "MethodNotAllowed", "Load images with POST", {
			Allow: "POST",
		});
	const response = await loadWithRetries(await request.text(), fetch).catch(
		(error: unknown) => {
			if (!(error instanceof Refusal)) throw error;
			logRefusal(error.reason);
			return answer(error.status, "ImageRefused", error.message);
		},
	);
	return withPartition(response, partitionKey);
};
