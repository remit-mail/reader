import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { createJsonLogger, setLogger } from "@remit/logger";
import { AddressRefused } from "./address-refused.js";
import {
	IMAGE_MAX_BYTES,
	type ImageFetch,
	serveImageProxy,
} from "./image-proxy.js";

const PICTURE = "https://images.example.org/a";

// What the proxy must never ask for, as the address in the email or as a redirect.
const FORBIDDEN = [
	["Scheme", "ftp://images.example.org/a.png"],
	["Scheme", "file:///etc/passwd"],
	["Scheme", "data:image/png;base64,AAAA"],
	["Port", "https://images.example.org:8080/a.png"],
	["Credentials", "https://user:password@example.org/a.png"],
	["Hostname", "https://8.8.8.8/a"],
	["Hostname", "http://169.254.169.254/latest/meta-data"],
	["Hostname", "http://2130706433/a"],
	["Hostname", "http://0x7f000001/a"],
	["Hostname", "http://0177.0.0.1/a"],
	["Hostname", "http://127.0.0.1./a"],
	["Hostname", "http://[::ffff:127.0.0.1]/a"],
	["Hostname", "https://[2606:4700:4700::1111]/a"],
	["Hostname", "http://localhost/a"],
	["Hostname", "http://printer/a"],
	["Hostname", "http://foo.localhost./a"],
	["Hostname", "http://printer.local/a"],
	["Hostname", "http://router.home.arpa/a"],
] as const;

const image = (
	headers: Record<string, string> = {},
	body: BodyInit = "image bytes",
): Response =>
	new Response(body, { headers: { "Content-Type": "image/png", ...headers } });

const redirect = (location?: string, status = 302): Response =>
	new Response("moved", {
		status,
		headers: location === undefined ? {} : { Location: location },
	});

/** Asks for a picture on a made-up network, and keeps what was asked of it. */
const load = (
	address: string,
	upstream: (url: string) => Response | Promise<Response> = () => image(),
	init: RequestInit = {},
) => {
	const fetch = mock.fn<ImageFetch>(async (url) => upstream(String(url)));
	return {
		asked: () => fetch.mock.calls.map((call) => String(call.arguments[0])),
		sent: () => fetch.mock.calls.map((call) => call.arguments[1]),
		response: serveImageProxy(
			new Request("https://app.remit.test/api/image-proxy", {
				method: "POST",
				body: address,
				...init,
			}),
			"server-tenant",
			fetch,
		),
	};
};

let lines: Record<string, unknown>[] = [];
const refusals = () =>
	lines
		.filter((line) => line.event === "image.refused")
		.map((line) => line.reason);

/** Lets every retry pass without its wait. */
const throughRetries = async (response: Promise<Response>) => {
	let answered = false;
	const done = response.finally(() => {
		answered = true;
	});
	while (!answered) {
		await new Promise((resolve) => setImmediate(resolve));
		mock.timers.runAll();
	}
	return done;
};

beforeEach(() => {
	lines = [];
	setLogger(
		createJsonLogger({
			level: "trace",
			write: (line) => lines.push(JSON.parse(line)),
		}),
	);
});
afterEach(() => {
	mock.restoreAll();
	mock.timers.reset();
	setLogger(createJsonLogger());
});

describe("external image proxy", () => {
	it("refuses missing or malformed URLs with 400", async () => {
		for (const url of ["", "not a URL"])
			assert.equal((await load(url).response).status, 400);
		assert.deepEqual(refusals(), ["Hostname", "Hostname"]);
	});

	it("refuses another method than POST with 405", async () => {
		const { response } = load(PICTURE, undefined, {
			method: "GET",
			body: undefined,
		});
		const { status, headers } = await response;
		assert.equal(status, 405);
		assert.equal(headers.get("Allow"), "POST");
	});

	for (const [reason, url] of FORBIDDEN) {
		it(`refuses with 403 before fetching (${reason}): ${url}`, async () => {
			const { response, asked } = load(url);
			assert.equal((await response).status, 403);
			assert.deepEqual(asked(), []);
			assert.deepEqual(refusals(), [reason]);
		});

		it(`refuses a redirect without fetching its target (${reason}): ${url}`, async () => {
			const { response, asked } = load(
				"https://images.example.org/first",
				(from) =>
					redirect(
						from.endsWith("/first") ? "https://cdn.example.org/second" : url,
					),
			);
			const { status, headers } = await response;
			assert.equal(status, 403);
			assert.equal(headers.has("Location"), false);
			assert.equal(headers.has("X-Remit-Partition"), false);
			assert.deepEqual(asked(), [
				"https://images.example.org/first",
				"https://cdn.example.org/second",
			]);
			assert.deepEqual(refusals(), [reason]);
		});
	}

	it("checks a redirect that names only a host", async () => {
		const { response, asked } = load(PICTURE, () =>
			redirect("//127.0.0.1/secret"),
		);
		assert.equal((await response).status, 403);
		assert.equal(asked().length, 1);
	});

	it("refuses with 403, without a retry, what the fetch of the host refuses", async () => {
		const { response, asked } = load(PICTURE, (url) => {
			if (url === PICTURE) return redirect("/b");
			throw new AddressRefused();
		});
		const refused = await response;
		assert.equal(refused.status, 403);
		assert.equal((await refused.json()).code, "ImageRefused");
		assert.equal(asked().length, 2);
		assert.deepEqual(refusals(), ["Address"]);
	});

	for (const status of [301, 302, 303, 307, 308])
		it(`follows a ${status} to the image`, async () => {
			const cancelled = mock.fn();
			const { response, asked, sent } = load(
				"https://images.example.org/dir/a?id=1",
				(url) => {
					if (url === "https://images.example.org/dir/a?id=1")
						return new Response(new ReadableStream({ cancel: cancelled }), {
							status,
							headers: {
								Location: "../b?id=2",
								"Set-Cookie": "tracking=1",
							},
						});
					if (url === "https://images.example.org/b?id=2")
						return redirect("http://cdn.example.org/c#part", status);
					return image();
				},
			);
			assert.equal(await (await response).text(), "image bytes");
			assert.deepEqual(asked(), [
				"https://images.example.org/dir/a?id=1",
				"https://images.example.org/b?id=2",
				"http://cdn.example.org/c",
			]);
			for (const init of sent()) {
				assert.equal(init.redirect, "manual");
				assert.deepEqual(init.headers, {
					"User-Agent": "Remit-Image-Proxy/1.0",
					Accept: "image/*",
				});
			}
			assert.equal(cancelled.mock.callCount(), 1);
		});

	it("follows 20 redirects and refuses the next", async () => {
		const chain = (length: number) =>
			load("https://images.example.org/0", (url) => {
				const step = Number(new URL(url).pathname.slice(1));
				return step === length ? image() : redirect(`/${step + 1}`);
			});
		assert.equal(await (await chain(20).response).text(), "image bytes");
		const { response, asked } = chain(21);
		assert.equal((await response).status, 403);
		assert.equal(asked().length, 21);
		assert.deepEqual(refusals(), ["TooManyRedirects"]);
	});

	it("refuses a redirect without a usable Location with 502", async () => {
		for (const location of [undefined, "https://"]) {
			const { response, asked } = load(PICTURE, () => redirect(location));
			assert.equal((await response).status, 502);
			assert.equal(asked().length, 1);
		}
		assert.deepEqual(refusals(), ["Upstream", "Upstream"]);
	});

	it("starts again at the first address when a redirect target fails", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		let failures = 1;
		const { response, asked } = load(PICTURE, (url) => {
			if (url.endsWith("/a")) return redirect("/b");
			return failures-- > 0 ? new Response(null, { status: 503 }) : image();
		});
		assert.equal((await throughRetries(response)).status, 200);
		assert.deepEqual(
			asked().map((url) => new URL(url).pathname),
			["/a", "/b", "/a", "/b"],
		);
	});

	it("gives up after ten attempts, and logs nothing of the address", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const { response, asked } = load(
			"https://images.example.org/private?tracking=secret",
			(url) => {
				throw new Error(`fetch failed: ${url}`);
			},
		);
		const unavailable = await throughRetries(response);
		assert.equal(unavailable.status, 502);
		assert.equal((await unavailable.json()).code, "ImageUnavailable");
		assert.equal(asked().length, 10);
		assert.deepEqual(refusals(), ["Upstream"]);
		assert.doesNotMatch(
			JSON.stringify(lines),
			/example\.org|private|tracking|secret/,
		);
	});

	it("ends a fetch without an answer after 15 seconds, and waits longer before each retry", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const waits: number[] = [];
		const schedule = globalThis.setTimeout;
		mock.method(globalThis, "setTimeout", ((run: () => void, ms: number) => {
			waits.push(ms);
			return schedule(run, ms);
		}) as typeof setTimeout);
		const fetch = mock.fn<ImageFetch>(
			(_url, { signal }) =>
				new Promise((_resolve, reject) =>
					signal?.addEventListener("abort", () => reject(new Error("late"))),
				),
		);
		const response = await throughRetries(
			serveImageProxy(
				new Request("https://app.remit.test/api/image-proxy", {
					method: "POST",
					body: PICTURE,
				}),
				"server-tenant",
				fetch,
			),
		);
		assert.equal(response.status, 502);
		assert.equal(fetch.mock.callCount(), 10);
		assert.deepEqual(
			waits.filter((ms) => ms !== 15_000),
			[100, 200, 400, 800, 1600, 3200, 6400, 12800, 25600],
		);
	});

	it("cancels a pending upstream read without a refusal when the client stops reading", async () => {
		const pulled = Promise.withResolvers<void>();
		const cancelled = mock.fn();
		const { response } = load(PICTURE, () =>
			image(
				{},
				new ReadableStream(
					{
						pull() {
							pulled.resolve();
							return new Promise(() => undefined);
						},
						cancel: cancelled,
					},
					{ highWaterMark: 0 },
				),
			),
		);
		const reader = (await response).body?.getReader();
		const read = reader?.read();
		await pulled.promise;
		await reader?.cancel();
		assert.equal((await read)?.done, true);
		assert.equal(cancelled.mock.callCount(), 1);
		assert.deepEqual(refusals(), []);
	});

	it("refuses any other status with 502", async () => {
		const { response } = load(
			PICTURE,
			() => new Response(null, { status: 404 }),
		);
		assert.equal((await response).status, 502);
		assert.deepEqual(refusals(), ["Upstream"]);
	});

	it("refuses HTML, missing MIME and SVG with 415", async () => {
		for (const mime of ["text/html", "", "image/svg+xml; charset=utf-8"]) {
			const { response } = load(PICTURE, () => image({ "Content-Type": mime }));
			assert.equal((await response).status, 415);
		}
		assert.deepEqual(refusals(), ["MediaType", "MediaType", "MediaType"]);
	});

	it("refuses advertised oversize responses with 413", async () => {
		const { response } = load(PICTURE, () =>
			image({ "Content-Length": String(IMAGE_MAX_BYTES + 1) }),
		);
		assert.equal((await response).status, 413);
		assert.deepEqual(refusals(), ["TooLarge"]);
	});

	it("terminates an oversize stream even with a lying Content-Length", async () => {
		const cancelled = mock.fn();
		const { response } = load(PICTURE, () =>
			image(
				{ "Content-Length": "1" },
				new ReadableStream({
					start(controller) {
						controller.enqueue(new Uint8Array(IMAGE_MAX_BYTES));
						controller.enqueue(new Uint8Array(1));
					},
					cancel: cancelled,
				}),
			),
		);
		await assert.rejects((await response).arrayBuffer(), /refused/);
		assert.equal(cancelled.mock.callCount(), 1);
		assert.deepEqual(refusals(), ["TooLarge"]);
	});

	it("terminates an image body that stalls after response headers", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const cancelled = mock.fn();
		const { response } = load(PICTURE, () =>
			image({}, new ReadableStream({ cancel: cancelled })),
		);
		const body = (await response).arrayBuffer();
		mock.timers.tick(15_000);
		await assert.rejects(body, /refused/);
		assert.equal(cancelled.mock.callCount(), 1);
		assert.deepEqual(refusals(), ["Upstream"]);
	});

	it("returns good images with tenant provenance and only safe headers", async () => {
		const { response, sent } = load(
			"https://images.example.org:443/a?tracking=secret",
			() =>
				image({
					"Set-Cookie": "tracking=1",
					"X-Remit-Partition": "forged",
					Location: "https://evil.example.org",
				}),
			{
				headers: {
					Authorization: "Bearer private",
					Referer: "https://private.example.org",
					"X-Custom": "private",
				},
			},
		);
		const picture = await response;
		assert.equal(await picture.text(), "image bytes");
		assert.deepEqual(Object.fromEntries(picture.headers), {
			"cache-control": "private, max-age=3600",
			"content-security-policy": "sandbox; default-src 'none'",
			"content-type": "image/png",
			"x-content-type-options": "nosniff",
			"x-remit-partition": "server-tenant",
		});
		assert.deepEqual(sent()[0]?.headers, {
			"User-Agent": "Remit-Image-Proxy/1.0",
			Accept: "image/*",
		});
		assert.deepEqual(lines, []);
	});

	it("allows HTTP port 80", async () => {
		const { response } = load("http://images.example.org:80/a");
		assert.equal(await (await response).text(), "image bytes");
	});
});
