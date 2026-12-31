import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, it } from "node:test";
import { microsoftCaller } from "./call.js";

/** The `Retry-After` of each request that Microsoft refuses, before it takes one. */
let refusals: string[] = [];
let asked: string[] = [];
const microsoft = createServer((request, response) => {
	asked.push(`${request.method}`);
	const retryAfter = refusals.shift();
	response.writeHead(retryAfter ? 429 : 200, {
		"content-type": "application/json",
		...(retryAfter && { "retry-after": retryAfter }),
	});
	response.end(
		JSON.stringify(
			retryAfter ? { error: { code: "ApplicationThrottled" } } : { value: [] },
		),
	);
});
before(() => new Promise<void>((ok) => microsoft.listen(0, "127.0.0.1", ok)));
after(() => microsoft.close());
beforeEach(() => {
	asked = [];
});

const call = (method: "GET" | "POST" | "PATCH" | "DELETE") =>
	microsoftCaller(
		`http://127.0.0.1:${(microsoft.address() as AddressInfo).port}`,
	).call("token", { method, path: ["me", "events"] });

it("asks again after the seconds that Microsoft gives when a read is one too many", async () => {
	refusals = ["1", "1"];
	const start = performance.now();
	assert.deepEqual(await call("GET"), { value: [] });
	assert.deepEqual(asked, ["GET", "GET", "GET"]);
	assert.ok(performance.now() - start >= 1_900);
});

it("doesn't wait for minutes on end", async () => {
	refusals = ["1", "120"];
	await assert.rejects(call("GET"), /429 ApplicationThrottled/);
	assert.deepEqual(asked, ["GET", "GET"]);
});

for (const method of ["POST", "PATCH", "DELETE"] as const) {
	it(`never sends a ${method} again`, async () => {
		refusals = ["1"];
		await assert.rejects(call(method), /429 ApplicationThrottled/);
		assert.deepEqual(asked, [method]);
	});
}
