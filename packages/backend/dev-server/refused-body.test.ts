import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, it, mock } from "node:test";
import { format } from "node:util";

let server: Server;

before(async () => {
	process.env.CORS_ALLOWED_ORIGINS = "*";
	process.env.SERVER_PORT = "0";
	server = (await import("./server.js")).listener;
	if (!server.listening) {
		await new Promise<void>((resolve) => server.once("listening", resolve));
	}
});

after(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

it("logs one line with the status for a refused body", async () => {
	const log = mock.method(console, "error", () => {});
	const { port } = server.address() as AddressInfo;
	const refused = [
		{ type: "application/json", body: '{"note":plum}', status: 400 },
		{
			type: "application/x-www-form-urlencoded",
			body: "note=plum&".repeat(1001),
			status: 413,
		},
	];

	for (const { type, body, status } of refused) {
		log.mock.resetCalls();
		const response = await fetch(`http://127.0.0.1:${port}/accounts`, {
			method: "POST",
			headers: { "content-type": type },
			body,
		});

		assert.equal(response.status, status);
		const logged = log.mock.calls.map((call) => format(...call.arguments));
		assert.deepEqual(logged, [`Request body refused with status ${status}`]);
	}
});
