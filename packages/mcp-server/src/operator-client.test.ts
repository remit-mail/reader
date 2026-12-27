import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MCP_ACCOUNT_SCOPE } from "@remit/auth-service/scopes";
import type { RemitClient } from "@remit/backend/create-remit-client";
import { ClassificationPresetId } from "@remit/domain-enums";
import type { McpDeps } from "./deps.js";
import { createOperatorClient } from "./operator-client.js";
import { createMcpHandler } from "./server.js";
import { callTool } from "./test-call-tool.js";
import { testApiConfig } from "./test-rule-deps.js";

const ORIGIN = "https://operator.remit.test";
const USER_ID = "operator-client-test-user";

describe("a refused settings change", () => {
	it("names the field the API refuses, and not the key sent beside it", async () => {
		const client = createOperatorClient(
			ORIGIN,
			{
				config: testApiConfig(ORIGIN),
				client: async () => ({}) as RemitClient,
			},
			USER_ID,
		);
		const settings = createMcpHandler(
			{ userId: USER_ID, scopes: [MCP_ACCOUNT_SCOPE] },
			{ apiClient: () => client } as unknown as McpDeps,
			false,
		);
		const result = await callTool(settings, "update_user_settings", {
			classificationPresetId: ClassificationPresetId.Jev,
			classificationApiKey: "key-that-stays-private",
			classificationDailyLimit: 2 ** 31,
		});
		assert.equal(result.isError, true);
		assert.equal(
			result.content[0]?.text,
			'invalid_request: Invalid request: /requestBody/classificationDailyLimit: must match format "int32"',
		);
	});
});
