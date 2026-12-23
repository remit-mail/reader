import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createCalendarSqliteClient } from "@remit/backend/calendar-sqlite-fixture";
import type { ApiConfig } from "@remit/backend/serve";
import { createClient } from "../../../build/remit-client/client/index.js";
import { MCP_CALENDAR_SCOPE } from "./auth/scopes.js";
import type { CalendarClient } from "./calendar-tools.js";
import type { McpDeps } from "./deps.js";
import { createCalendarClient } from "./local-api-client.js";
import { createMcpHandler } from "./server.js";
import { callTool } from "./test-call-tool.js";

const ORIGIN = "https://calendar.remit.test";
const USER_ID = "calendar-user";
const MISSING_ID = "0".repeat(25);

const config: ApiConfig = {
	auth: {
		mode: "BetterAuthJwt",
		contentSigningSecret: "calendar-tool-content-secret",
		signIn: "Enabled",
		selfSignUp: "Disabled",
	},
	corsAllowedOrigins: [],
	publicOrigin: ORIGIN,
	contentDeliveryDomain: ORIGIN,
	msOAuth: { mode: "Disabled" },
	selfUpdate: "Disabled",
	updateControlDir: "/tmp/unused",
	commit: "test",
	textMemoryBytes: 1024 * 1024,
	responseValidation: "Skip",
};

let api: CalendarClient;
let cleanup: () => void;

before(async () => {
	const store = await createCalendarSqliteClient();
	cleanup = store.cleanup;
	api = createCalendarClient(ORIGIN, config, store.client, USER_ID);
});

after(() => cleanup());

const refusalOf = async (
	client: CalendarClient,
	name: string,
	args: Record<string, unknown>,
): Promise<string | undefined> => {
	const handler = createMcpHandler(
		{ userId: USER_ID, scopes: [MCP_CALENDAR_SCOPE] },
		{ calendarClient: () => client } as unknown as McpDeps,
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
			{ calendarClient: () => api } as unknown as McpDeps,
			false,
		);
		const result = await callTool(handler, "refresh_calendars", {});
		assert.notEqual(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /"requestedAt":\s*\d+/);
	});
});
