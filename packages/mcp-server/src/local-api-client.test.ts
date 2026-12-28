import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MCP_ACCOUNT_SCOPE } from "@remit/auth-service/scopes";
import type { RemitClient } from "@remit/backend/create-remit-client";
import { ClassificationPresetId } from "@remit/domain-enums";
import type { McpDeps } from "./deps.js";
import { createMcpHandler } from "./server.js";
import { callTool } from "./test-call-tool.js";
import { testApi } from "./test-rule-deps.js";

describe("a refused settings change", () => {
	it("names the field the API refuses, and not the key sent beside it", async () => {
		const settings = createMcpHandler(
			{ userId: "refused-settings-user", scopes: [MCP_ACCOUNT_SCOPE] },
			{ apiClient: testApi({} as RemitClient) } as unknown as McpDeps,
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
