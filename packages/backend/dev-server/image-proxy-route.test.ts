import assert from "node:assert/strict";
import dns from "node:dns";
import type { Server } from "node:http";
import { type AddressInfo, isIP } from "node:net";
import { after, before, describe, it, mock } from "node:test";
import express from "express";
import type { HandlerIdentity } from "../src/types.js";
import { imageProxyRoute } from "./image-proxy-route.js";

const PICTURE = "https://images.example.org/private?tracking=secret";

const ask = (origin: string, headers: Record<string, string> = {}) =>
	fetch(`${origin}/image-proxy`, {
		method: "POST",
		body: PICTURE,
		headers: { "Content-Type": "text/plain;charset=UTF-8", ...headers },
	});

const originOf = (server: Server): string =>
	`http://127.0.0.1:${(server.address() as AddressInfo).port}`;

describe("POST /image-proxy", () => {
	let server: Server;
	let identity: HandlerIdentity;
	const loadPicture = mock.fn(
		async (_url: URL) =>
			new Response("image bytes", { headers: { "Content-Type": "image/png" } }),
	);

	before(async () => {
		const app = express();
		app.post(
			"/image-proxy",
			imageProxyRoute(async () => identity, loadPicture),
		);
		await new Promise<void>((resolve) => {
			server = app.listen(0, "127.0.0.1", () => resolve());
		});
	});
	after(() => server.close());

	it("answers a signed-in person with the picture and whose it is", async () => {
		identity = {
			kind: "user",
			accountConfigId: "config-1",
			sub: "sub-1",
			email: "reader@example.com",
		};
		const response = await ask(originOf(server));
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("X-Remit-Partition"), "config-1");
		assert.equal(response.headers.get("Content-Type"), "image/png");
		assert.equal(await response.text(), "image bytes");
		assert.equal(String(loadPicture.mock.calls[0]?.arguments[0]), PICTURE);
	});

	it("answers 401 without a sign-in, and fetches nothing", async () => {
		loadPicture.mock.resetCalls();
		identity = { kind: "anonymous" };
		assert.equal((await ask(originOf(server))).status, 401);
		assert.equal(loadPicture.mock.callCount(), 0);
	});
});

describe("POST /image-proxy through the dev-server's own app", () => {
	let server: Server;

	before(async () => {
		process.env.SERVER_PORT = "0";
		process.env.CORS_ALLOWED_ORIGINS = "*";
		process.env.LOCAL_ACCOUNT_CONFIG_ID = "config-1";
		process.env.LOCAL_EMAIL = "reader@example.com";
		server = (await import("./server.js")).listener;
		if (!server.listening)
			await new Promise<void>((resolve) => server.once("listening", resolve));
	});
	after(() => {
		mock.restoreAll();
		server.close();
	});

	it("refuses a picture whose host is inside the network", async () => {
		const lookup = dns.lookup;
		mock.method(dns, "lookup", ((host: string, ...rest: never[]) =>
			(lookup as (...args: unknown[]) => void)(
				isIP(host) ? host : "127.0.0.1",
				...rest,
			)) as typeof dns.lookup);
		const response = await ask(originOf(server));
		assert.equal(response.status, 403);
		assert.deepEqual(await response.json(), {
			code: "ImageRefused",
			message: "Address refused",
		});
	});
});
