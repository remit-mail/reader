import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ClassificationTestInputSchema } from "@remit/api-zod-schemas";
import { testClassificationProviderFor } from "@remit/backend/user-settings-operations";
import type { McpDeps } from "./deps.js";
import { asJson } from "./tool-result.js";

/**
 * Written by hand, because it does one thing its operation doesn't: without a
 * key it drops the `baseUrl` it was given. Otherwise an assistant could have
 * the saved key sent to an address of its own choice.
 */
export const registerClassificationTestTool = (
	server: McpServer,
	deps: McpDeps,
	accountConfigId: string,
): void => {
	server.registerTool(
		"test_classification_provider",
		{
			description:
				"Test classification settings against a built-in sample message without saving them.",
			annotations: { readOnlyHint: true, openWorldHint: true },
			inputSchema: ClassificationTestInputSchema.shape,
		},
		async (input) => {
			const result = await testClassificationProviderFor(
				deps.client,
				accountConfigId,
				input.apiKey === "" ? { ...input, baseUrl: "" } : input,
			);
			if (!result.ok) throw new Error(result.error.message);
			return asJson(result.value);
		},
	);
};
