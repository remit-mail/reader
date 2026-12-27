import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
	MCP_ACCOUNT_SCOPE,
	MCP_CALENDAR_SCOPE,
} from "@remit/auth-service/scopes";
import { createCalendarSqliteClient } from "@remit/backend/calendar-sqlite-fixture";
import {
	type Client,
	createClient,
} from "../../../build/remit-client/client/index.js";
import type { McpDeps } from "./deps.js";
import { createMcpHandler } from "./server.js";
import { callTool } from "./test-call-tool.js";
import { testApi } from "./test-rule-deps.js";

const ORIGIN = "https://calendar.remit.test";
const USER_ID = "calendar-user";
const MISSING_ID = "0".repeat(25);

let api: Client;
let cleanup: () => void;

before(async () => {
	const store = await createCalendarSqliteClient();
	cleanup = store.cleanup;
	api = testApi(store.client)(USER_ID);
});

after(() => cleanup());

const refusalOf = async (
	client: Client,
	name: string,
	args: Record<string, unknown>,
): Promise<string | undefined> => {
	const handler = createMcpHandler(
		{ userId: USER_ID, scopes: [MCP_CALENDAR_SCOPE] },
		{ apiClient: () => client } as unknown as McpDeps,
		false,
	);
	const result = await callTool(handler, name, args);
	assert.equal(result.isError, true);
	return result.content[0]?.text;
};

describe("a calendar tool the API refuses", () => {
	it("says which calendar does not exist", async () => {
		assert.equal(
			await refusalOf(api, "get_calendar", { calendarId: MISSING_ID }),
			`not_found: no calendar ${MISSING_ID} on this account`,
		);
	});

	it("says why an argument is refused", async () => {
		assert.equal(
			await refusalOf(api, "create_calendar", {
				displayName: "Work",
				urlSegment: "work",
				timezone: "Nowhere/Land",
			}),
			'unknown_time_zone: "Nowhere/Land" is not a time zone this server can resolve — use an IANA name such as "Europe/Amsterdam"',
		);
	});

	it("passes on nothing of an answer that is not the API's own", async () => {
		const gateway = createClient({
			baseUrl: ORIGIN,
			fetch: async () => new Response("proxy-secret", { status: 502 }),
		});
		assert.equal(
			await refusalOf(gateway, "list_calendars", {}),
			"The API answered 502 without a reason.",
		);
	});
});

describe("refresh_calendars", () => {
	it("reaches the refresh and not a calendar of that name", async () => {
		const handler = createMcpHandler(
			{ userId: USER_ID, scopes: [MCP_CALENDAR_SCOPE] },
			{ apiClient: () => api } as unknown as McpDeps,
			false,
		);
		const result = await callTool(handler, "refresh_calendars", {});
		assert.notEqual(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /"requestedAt":\s*\d+/);
	});
});

const answerOf = async (name: string, args: Record<string, unknown>) => {
	const handler = createMcpHandler(
		{ userId: USER_ID, scopes: [MCP_CALENDAR_SCOPE] },
		{ apiClient: () => api } as unknown as McpDeps,
		false,
	);
	const result = await callTool(handler, name, args);
	assert.notEqual(result.isError, true, result.content[0]?.text);
	return JSON.parse(result.content[0]?.text ?? "");
};

describe("the arguments of a contract tool", () => {
	it("reach the header, the path and the body they belong to", async () => {
		const calendar = await answerOf("create_calendar", {
			displayName: "Work",
			urlSegment: "arguments",
		});
		const event = await answerOf("create_calendar_event", {
			calendarId: calendar.calendarId,
			summary: "Lunch",
			start: "2027-01-11T12:00:00+01:00",
			end: "2027-01-11T13:00:00+01:00",
		});
		const change = {
			calendarObjectId: event.calendarObjectId,
			calendarId: calendar.calendarId,
			ifMatch: event.etag,
			summary: "Long lunch",
		};
		const changed = await answerOf("update_calendar_event", change);
		assert.equal(changed.summary, "Long lunch");
		assert.match(
			(await refusalOf(api, "update_calendar_event", change)) ?? "",
			/^precondition_failed: /,
		);
	});

	it("are refused when the tool does not know them", async () => {
		assert.match(
			(await refusalOf(api, "list_calendars", { please: true })) ?? "",
			/Unrecognized key: "please"/,
		);
	});
});

describe("list_calendar_free_busy", () => {
	it("gives an assistant the busy times without the list that is for the app", async () => {
		const calendar = await answerOf("create_calendar", {
			displayName: "Busy",
			urlSegment: "busy",
		});
		await answerOf("create_calendar_event", {
			calendarId: calendar.calendarId,
			summary: "Dentist",
			start: "2027-02-01T12:00:00Z",
			end: "2027-02-01T13:00:00Z",
		});
		assert.deepEqual(
			await answerOf("list_calendar_free_busy", {
				from: "2027-02-01T00:00:00Z",
				to: "2027-02-02T00:00:00Z",
			}),
			{
				items: [
					{
						start: "2027-02-01T12:00:00+00:00",
						end: "2027-02-01T13:00:00+00:00",
					},
				],
			},
		);
	});
});

describe("update_account", () => {
	it("takes no answer about the classification service from an assistant", async () => {
		const sent: unknown[] = [];
		const client = createClient({
			baseUrl: ORIGIN,
			fetch: async (request) => {
				sent.push(await new Request(request).json());
				return Response.json({});
			},
		});
		const handler = createMcpHandler(
			{ userId: USER_ID, scopes: [MCP_ACCOUNT_SCOPE] },
			{ apiClient: () => client } as unknown as McpDeps,
			false,
		);
		const change = { accountId: MISSING_ID, displayName: "Work" };

		const refused = await callTool(handler, "update_account", {
			...change,
			outsideClassification: "Allowed",
			outsideClassificationBaseUrl: "https://classify.example",
		});
		assert.equal(refused.isError, true);
		assert.match(refused.content[0]?.text ?? "", /outsideClassification/);
		assert.deepEqual(sent, []);

		await callTool(handler, "update_account", change);
		assert.deepEqual(sent, [{ displayName: "Work" }]);
	});
});
