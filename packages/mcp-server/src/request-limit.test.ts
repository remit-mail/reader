import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { createAdaptorServer } from "@hono/node-server";
import { REQUEST_MAX_BYTES, withRequestLimit } from "./request-limit.js";

describe("the size of a request to the connector", () => {
	const served: number[] = [];
	const server = createAdaptorServer({
		fetch: withRequestLimit(async (request) => {
			served.push((await request.text()).length);
			return Response.json({});
		}),
	});
	let url: string;

	before(async () => {
		await once(server.listen(0, "127.0.0.1"), "listening");
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	});
	after(() => server.close());

	const declared = (bytes: number): BodyInit => "a".repeat(bytes);
	const streamed = (bytes: number): BodyInit =>
		new Blob(["a".repeat(bytes)]).stream();

	for (const [kind, bodyOf] of Object.entries({ declared, streamed })) {
		it(`takes a ${kind} body up to the limit, and refuses one byte more`, async () => {
			const send = (bytes: number): Promise<Response> =>
				fetch(url, {
					method: "POST",
					body: bodyOf(bytes),
					duplex: "half",
				} as RequestInit);
			served.length = 0;
			assert.equal((await send(REQUEST_MAX_BYTES)).status, 200);
			const refused = await send(REQUEST_MAX_BYTES + 1);
			assert.equal(refused.status, 413);
			assert.equal(refused.headers.get("content-type"), "application/json");
			assert.deepEqual(await refused.json(), {
				code: "payload_too_large",
				message: "The request is larger than 10 MB.",
			});
			assert.deepEqual(served, [REQUEST_MAX_BYTES]);
		});
	}

	it("leaves a request without a body alone", async () => {
		assert.equal((await fetch(url)).status, 200);
	});
});
