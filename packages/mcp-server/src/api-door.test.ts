import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createAdaptorServer } from "@hono/node-server";
import { MCP_SCOPES } from "@remit/auth-service/scopes";
import { OpenAPISpec } from "@remit/backend/api";
import { createApiDoor } from "./api-door.js";

const ORIGIN = "https://door.remit.test";

const doorFor = (scopes: readonly string[]) => {
	const served: string[] = [];
	const door = createApiDoor({
		origin: ORIGIN,
		verifier: {
			verify: async () => ({ ok: true, principal: { userId: "u", scopes } }),
		},
		serveApi: async (request) => {
			served.push(`${request.method} ${new URL(request.url).pathname}`);
			return Response.json({});
		},
	});
	const call = (
		method: string,
		path: string,
		body = method === "GET" ? undefined : "{}",
		version = "e",
	): Promise<Response> =>
		door(
			new Request(`${ORIGIN}/mcp/api${path}`, {
				method,
				headers: { authorization: "Bearer t", "if-match": version },
				body,
			}),
		);
	return { call, served };
};

const operations = Object.entries(OpenAPISpec.paths ?? {}).flatMap(
	([path, item]) =>
		Object.entries((item ?? {}) as Record<string, Record<string, unknown>>).map(
			([method, marks]) => {
				return {
					id: String(marks.operationId),
					method: method.toUpperCase(),
					path: `${path.replace(/\{.*?\}/g, "x")}?confirmation=c`,
					scope: marks["x-remit-scope"],
					isTool: marks["x-remit-not-tool"] === undefined,
				};
			},
		),
);

const bodyOf = async (response: Response) => {
	assert.equal(response.headers.get("content-type"), "application/json");
	return (await response.json()) as {
		code: string;
		message: string;
		details?: { scope: string };
	};
};

describe("the permissions of the token door", () => {
	it("keeps the screen's own operations and the operator's shut for a full sign-in", async () => {
		const { call } = doorFor(MCP_SCOPES);
		const shut: string[] = [];
		for (const { id, method, path } of operations) {
			const response = await call(method, path);
			if (response.status === 200) continue;
			assert.equal((await bodyOf(response)).code, "forbidden", id);
			shut.push(id);
		}
		assert.deepEqual(
			shut.sort(),
			operations
				.filter(({ scope, isTool }) => scope === "operator" || !isTool)
				.map(({ id }) => id)
				.sort(),
		);
		for (const id of [
			"ConnectedAppOperations_disconnectApp",
			"ConnectedAppOperations_listConnectedApps",
			"MeOperations_deleteMe",
			"MicrosoftOAuthOperations_microsoftOAuthStart",
			"PeopleOperations_createPasswordReset",
			"PeopleOperations_createStepUp",
		])
			assert.ok(shut.includes(id), id);
	});

	it("keeps the screen's own operations shut whatever a token holds", async () => {
		const { call, served } = doorFor([...MCP_SCOPES, "operator"]);
		for (const { method, path, isTool } of operations)
			if (!isTool) assert.equal((await call(method, path)).status, 403);
		assert.deepEqual(served, []);
	});

	it("opens nothing to a sign-in without permissions", async () => {
		const { call, served } = doorFor([]);
		for (const { id, method, path } of operations)
			assert.equal((await call(method, path)).status, 403, id);
		assert.deepEqual(served, []);
	});

	it("names the permission that is missing, and asks for every one", async () => {
		const reader = await doorFor(["mail:read"]).call(
			"POST",
			"/messages/x/draft",
		);
		assert.equal(reader.status, 403);
		assert.deepEqual((await bodyOf(reader)).details, { scope: "mail:send" });
		const sender = await doorFor(["mail:send"]).call(
			"POST",
			"/messages/x/draft",
		);
		assert.deepEqual((await bodyOf(sender)).details, { scope: "mail:read" });
		const both = doorFor(["mail:read", "mail:send"]);
		assert.equal((await both.call("POST", "/messages/x/draft")).status, 200);
	});

	for (const [erased, method, path, body] of [
		["Trash", "POST", "/accounts/x/trash/empty"],
		["a folder", "DELETE", "/accounts/x/mailboxes/x?permanent=true"],
		["an empty folder", "DELETE", "/accounts/x/mailboxes/x"],
		["a mail account", "DELETE", "/accounts/x"],
		["a sign-in", "DELETE", "/accounts/x/sign-in"],
		["chosen mail", "POST", "/messages/delete", '{"permanent":true}'],
		// The API reads these as true, or refuses them.
		["mail with a text", "POST", "/messages/delete", '{"permanent":"true"}'],
		["mail with a number", "POST", "/messages/delete", '{"permanent":1}'],
		["mail without a body it can read", "POST", "/messages/delete", "{"],
	] as const) {
		it(`erases ${erased} only with a confirmation`, async () => {
			const { call, served } = doorFor(["mail:actions", "account"]);
			const refused = await call(method, path, body);
			assert.equal(refused.status, 400);
			assert.equal((await bodyOf(refused)).code, "invalid_request");
			assert.deepEqual(served, []);
			const confirmed = `${path}${path.includes("?") ? "&" : "?"}confirmation=1`;
			assert.equal((await call(method, confirmed, body)).status, 200);
		});
	}

	it("moves mail to Trash without a confirmation", async () => {
		const { call } = doorFor(["mail:actions"]);
		for (const body of ["{}", '{"permanent":false}'])
			assert.equal((await call("POST", "/messages/delete", body)).status, 200);
	});

	it("lets no mail that may have arrived change or go again, unless the token says so", async () => {
		const asked: string[] = [];
		const door = createApiDoor({
			origin: ORIGIN,
			verifier: {
				verify: async () => ({
					ok: true,
					principal: { userId: "u", scopes: MCP_SCOPES },
				}),
			},
			serveApi: async (request) => {
				asked.push(new URL(request.url).search);
				return Response.json({});
			},
		});
		for (const [method, path] of [
			["POST", "/outbox/x/send"],
			["PATCH", "/outbox/x"],
			["POST", "/outbox/x/attachments"],
			["POST", "/outbox/x/attachments/from-message"],
			["POST", "/outbox/x/attachments/x/complete"],
			["POST", "/outbox/x/send?mayHaveArrived=true"],
			["GET", "/outbox/x"],
		])
			await door(
				new Request(`${ORIGIN}/mcp/api${path}`, {
					method,
					headers: { authorization: "Bearer t" },
				}),
			);
		assert.deepEqual(asked, [
			"?mayHaveArrived=false",
			"?mayHaveArrived=false",
			"?mayHaveArrived=false",
			"?mayHaveArrived=false",
			"?mayHaveArrived=false",
			"?mayHaveArrived=true",
			"",
		]);
	});

	it("makes a mail or an event without mailing anybody", async () => {
		const { call, served } = doorFor(MCP_SCOPES);
		for (const [path, field] of [
			["/outbox", { sendImmediately: true }],
			["/calendar-events", { attendees: [{ email: "kim@example.com" }] }],
		] as const) {
			const refused = await call("POST", path, JSON.stringify(field));
			assert.equal(refused.status, 400);
			assert.match((await bodyOf(refused)).message, / first/);
		}
		assert.deepEqual(served, []);
		const draft = JSON.stringify({ sendImmediately: false });
		assert.equal((await call("POST", "/outbox", draft)).status, 200);
		const alone = JSON.stringify({ attendees: [] });
		assert.equal((await call("POST", "/calendar-events", alone)).status, 200);
	});

	it("lets no program say that mail may go to the classification service", async () => {
		const { call, served } = doorFor(MCP_SCOPES);
		const answer = {
			displayName: "Work",
			outsideClassification: "Allowed",
			outsideClassificationBaseUrl: "https://classify.example",
		};
		const refused = await call("PATCH", "/accounts/x", JSON.stringify(answer));
		assert.equal(refused.status, 400);
		assert.match((await bodyOf(refused)).message, /Only a person/);
		assert.deepEqual(served, []);
		const name = JSON.stringify({ displayName: "Work" });
		assert.equal((await call("PATCH", "/accounts/x", name)).status, 200);
	});

	it("changes an event only from the version that was read", async () => {
		const { call, served } = doorFor(MCP_SCOPES);
		const refused = await call("PATCH", "/calendar-events/x", "{}", "");
		assert.equal(refused.status, 400);
		assert.match((await bodyOf(refused)).message, /If-Match is required/);
		assert.deepEqual(served, []);
		assert.equal((await call("PATCH", "/calendar-events/x")).status, 200);
	});

	it("reads a path the way the router that runs it does", async () => {
		const { call, served } = doorFor(["mail:read"]);
		for (const path of [
			"/messages/delete/",
			"/messages/delete//",
			"/messages/delete?x=/sidebar",
			"/sidebar/../messages/delete",
			"/%6Dessages/delete",
			"//messages/delete",
		])
			assert.notEqual((await call("POST", path)).status, 200, path);
		assert.deepEqual(served, []);
	});

	it("hands a request from the Node server on with its body", async () => {
		const door = createApiDoor({
			origin: ORIGIN,
			verifier: {
				verify: async () => ({
					ok: true,
					principal: { userId: "u", scopes: MCP_SCOPES },
				}),
			},
			serveApi: async (request) =>
				Response.json([
					request.method,
					new URL(request.url).pathname,
					await request.text(),
				]),
		});
		const server = createAdaptorServer({ fetch: door });
		await once(server.listen(0, "127.0.0.1"), "listening");
		const { port } = server.address() as AddressInfo;
		const response = await fetch(
			`http://127.0.0.1:${port}/mcp/api/messages/delete`,
			{ method: "POST", headers: { authorization: "Bearer t" }, body: "{}" },
		).finally(() => server.close());
		assert.deepEqual(await response.json(), ["POST", "/messages/delete", "{}"]);
	});

	it("answers 404 in JSON for an operation it doesn't know", async () => {
		const response = await doorFor(MCP_SCOPES).call("GET", "/nothing");
		assert.equal(response.status, 404);
		assert.equal((await bodyOf(response)).code, "not_found");
	});

	it("answers 500 in JSON when the check itself fails", async () => {
		const door = createApiDoor({
			origin: ORIGIN,
			verifier: { verify: () => Promise.reject(new Error("database is gone")) },
			serveApi: async () => Response.json({}),
		});
		const response = await door(
			new Request(`${ORIGIN}/mcp/api/sidebar`, {
				headers: { authorization: "Bearer t" },
			}),
		);
		assert.equal(response.status, 500);
		assert.ok(response.headers.get("x-correlation-id"));
		const { code, message } = await bodyOf(response);
		assert.equal(code, "internal_error");
		assert.doesNotMatch(message, /database/);
	});
});
