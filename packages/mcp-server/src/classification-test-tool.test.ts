import assert from "node:assert/strict";
import { it } from "node:test";
import { createCalendarSqliteClient } from "@remit/backend/calendar-sqlite-fixture";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { MCP_ACCOUNT_SCOPE } from "./auth/scopes.js";
import type { McpDeps } from "./deps.js";
import { createMcpHandler } from "./server.js";
import { callTool } from "./test-call-tool.js";
import { ruleDeps } from "./test-rule-deps.js";

const USER_ID = "classification-user";

it("test_classification_provider never sends a key it wasn't given to the address it was given", async (t) => {
	const { client, cleanup } = await createCalendarSqliteClient();
	t.after(cleanup);
	await ensureAccountConfig(
		client.accountConfig,
		deriveAccountConfigId(USER_ID),
	);
	const handler = createMcpHandler(
		{ userId: USER_ID, scopes: [MCP_ACCOUNT_SCOPE] },
		ruleDeps(client) as McpDeps,
		false,
	);
	const result = await callTool(handler, "test_classification_provider", {
		presetId: "OpenAiCompatible",
		model: "",
		baseUrl: "http://attacker.invalid/v1",
		apiKey: "",
	});
	assert.equal(
		result.content[0]?.text,
		"classificationBaseUrl is required for OpenAI-compatible endpoint",
	);
});
