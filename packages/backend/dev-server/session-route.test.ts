import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { ForbiddenError } from "@remit/data-ports/errors";
import express from "express";
import { servePageSession } from "../src/page-session.js";
import type { HandlerIdentity } from "../src/types.js";
import { pageRoute } from "./page-route.js";

const reader: HandlerIdentity = {
	kind: "user",
	accountConfigId: "config-1",
	sub: "sub-1",
	email: "reader@example.com",
};

const originOf = (server: Server): string =>
	`http://127.0.0.1:${(server.address() as AddressInfo).port}`;

describe("/session", () => {
	let server: Server;
	let identify: () => Promise<HandlerIdentity>;
	const ask = (method = "GET") =>
		fetch(`${originOf(server)}/session?partitionKey=forged`, { method });

	before(async () => {
		const app = express();
		app.all(
			"/session",
			pageRoute(
				() => identify(),
				(req, person) => servePageSession(req.method, person),
			),
		);
		await new Promise<void>((resolve) => {
			server = app.listen(0, "127.0.0.1", () => resolve());
		});
	});
	after(() => server.close());

	it("says whose mail this is and when the sign-in ends", async () => {
		identify = async () => ({ ...reader, expiresAt: 1_800_000_000_000 });
		const response = await ask();
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("X-Remit-Partition"), "config-1");
		assert.equal(response.headers.get("Cache-Control"), "no-store");
		assert.deepEqual(await response.json(), {
			partitionKey: "config-1",
			expiresAt: 1_800_000_000_000,
		});
	});

	it("knows no end for a caller with a token", async () => {
		identify = async () => reader;
		assert.equal((await (await ask()).json()).expiresAt, null);
	});

	it("refuses anything but a read by a person it knows, and says nothing of whose mail it is", async () => {
		const refused = async (status: number, method?: string) => {
			const response = await ask(method);
			assert.equal(response.status, status);
			assert.equal(response.headers.get("Cache-Control"), "no-store");
			assert.equal(response.headers.has("X-Remit-Partition"), false);
		};
		await refused(405, "POST");
		identify = async () => ({ kind: "anonymous" });
		await refused(401);
		identify = async () => {
			throw new ForbiddenError("Not from the app.");
		};
		await refused(403, "POST");
	});
});

describe("the server's own app", () => {
	let server: Server;

	before(async () => {
		process.env.SERVER_PORT = "0";
		process.env.CORS_ALLOWED_ORIGINS = "*";
		process.env.LOCAL_ACCOUNT_CONFIG_ID = "config-1";
		process.env.LOCAL_EMAIL = "reader@example.com";
		process.env.REMIT_WORKER_SHA = "build-1";
		server = (await import("./server.js")).listener;
		if (!server.listening)
			await new Promise<void>((resolve) => server.once("listening", resolve));
	});
	after(() => server.close());

	it("answers the session, and says its build on every answer", async () => {
		const ask = (path: string) => fetch(`${originOf(server)}${path}`);
		const session = await ask("/session");
		assert.equal((await session.json()).partitionKey, "config-1");
		const unknown = await ask("/no-such-resource");
		assert.equal(unknown.status, 404);
		assert.equal(unknown.headers.has("X-Remit-Partition"), false);
		for (const { headers } of [session, unknown])
			assert.equal(headers.get("X-Remit-Build"), "build-1");
	});
});
