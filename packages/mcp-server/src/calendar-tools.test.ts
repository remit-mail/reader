import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { buildSqliteClient } from "@remit/backend/compose-sqlite";
import type { ApiConfig } from "@remit/backend/serve";
import { createShippedSqliteFiles } from "@remit/drizzle-service/test-sqlite";
import { createClient } from "../../../build/remit-client/client/index.js";
import { MCP_CALENDAR_SCOPE } from "./auth/scopes.js";
import type { CalendarClient } from "./calendar-tools.js";
import type { McpDeps } from "./deps.js";
import { createCalendarClient } from "./local-api-client.js";
import { createMcpHandler } from "./server.js";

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
	responseValidation: "Skip",
};

let directory: string;
let api: CalendarClient;

before(async () => {
	directory = mkdtempSync(join(tmpdir(), "mcp-calendar-tools-"));
	createShippedSqliteFiles(directory);
	const client = await buildSqliteClient(
		{
			get: async () => ({ value: { state: "None" }, source: "Config" }),
			put: async () => {},
			delete: async () => {},
		},
		[{ name: "Inline", thresholds: { state: "Unset" } }],
	);
	api = createCalendarClient(ORIGIN, config, client, USER_ID);
});

after(() => rmSync(directory, { recursive: true, force: true }));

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
	const response = await handler(
		new Request("https://mcp.remit.test/mcp", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		}),
	);
	const { result } = (await response.json()) as {
		result: { isError?: boolean; content: { text: string }[] };
	};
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
