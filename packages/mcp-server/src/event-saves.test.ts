import assert from "node:assert/strict";
import { once } from "node:events";
import {
	createServer,
	type IncomingMessage,
	type RequestListener,
} from "node:http";
import { text } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { createEventSaver } from "./event-saves.js";
import { createLocalApi } from "./local-api-client.js";
import { testApiConfig } from "./test-rule-deps.js";

const ID = "0".repeat(25);
const EVENT = `/calendar-events/${ID}?calendarId=${ID}`;

/** A backend that notes what arrives, and then does what `answer` says. */
const backendThat = async (t: TestContext, answer: RequestListener) => {
	const arrived: { request: IncomingMessage; body: string }[] = [];
	const server = createServer(async (request, response) => {
		arrived.push({ request, body: await text(request) });
		answer(request, response);
	}).listen(0);
	t.after(() => server.close());
	await once(server, "listening");
	const address = server.address();
	assert.ok(typeof address === "object" && address);
	return { arrived, origin: `http://127.0.0.1:${address.port}` };
};

const ask = async (origin: string, method: string, path: string, body = "") => {
	const serve = createLocalApi(
		testApiConfig(origin),
		new Proxy({} as never, {
			get: () => assert.fail("the MCP server saves no event itself"),
		}),
		createEventSaver(origin, async ({ sub }) => `token-of-${sub}`),
	);
	const response = await serve(
		new Request(`https://mcp.remit.test${path}`, {
			method,
			headers: {
				authorization: "Bearer the-token-of-the-assistant",
				"if-match": '"1"',
			},
			body: body || undefined,
		}),
		{ userId: "kim", scopes: [] },
		"request-1",
	);
	return { status: response.status, body: await response.json() };
};

test("the backend saves an event for the person of the request, and its answer comes back", async (t) => {
	const { arrived, origin } = await backendThat(t, (_, response) =>
		response
			.writeHead(412, { "content-type": "application/json" })
			.end('{"code":"precondition_failed","message":"It changed."}'),
	);
	for (const [method, path, body] of [
		["POST", "/calendar-events", '{"summary":"Lunch"}'],
		["PATCH", EVENT, '{"summary":"Dinner"}'],
		["DELETE", EVENT, ""],
	] as const) {
		assert.deepEqual(await ask(origin, method, path, body), {
			status: 412,
			body: { code: "precondition_failed", message: "It changed." },
		});
		const { request, body: sent } = arrived.pop() ?? assert.fail(method);
		assert.deepEqual(
			[request.method, request.url, sent, request.headers["if-match"]],
			[method, path, body, '"1"'],
		);
		assert.equal(request.headers.authorization, "Bearer token-of-kim");
	}
});

test("a request whose answer is lost goes out once, and says that it may have been done", async (t) => {
	const losses: RequestListener[] = [
		(request) => request.socket.destroy(),
		(request, response) => {
			response.writeHead(200, { "content-length": 10 }).write("{");
			setImmediate(() => request.socket.destroy());
		},
	];
	for (const lose of losses) {
		const { arrived, origin } = await backendThat(t, lose);
		const lost = await ask(origin, "DELETE", EVENT);
		assert.equal(lost.status, 502);
		assert.match(lost.body.message, /may have been saved/);
		assert.equal(arrived.length, 1);
	}
});

test("a request is not sent again after an answer that asks for it", async (t) => {
	for (const status of [307, 421]) {
		const { arrived, origin } = await backendThat(t, (_, response) =>
			response.writeHead(status, { location: "/calendar-events" }).end("{}"),
		);
		assert.equal((await ask(origin, "DELETE", EVENT)).status, status);
		assert.equal(arrived.length, 1);
	}
});

test("nothing is saved when the backend can't be reached or refuses the token", async (t) => {
	const { origin } = await backendThat(t, (_, response) =>
		response.writeHead(401).end("{}"),
	);
	const refused = await ask(origin, "DELETE", EVENT);
	assert.equal(refused.status, 500);
	assert.match(refused.body.message, /refused the request. Nothing was saved/);

	const unreached = await ask("http://127.0.0.1:1", "DELETE", EVENT);
	assert.equal(unreached.status, 503);
	assert.match(unreached.body.message, /can't be reached. Nothing was saved/);
});
