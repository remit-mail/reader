import assert from "node:assert/strict";
import type { McpRequestHandler } from "./server.js";

type ToolResult = { isError?: boolean; content: { text: string }[] };

export const callTool = async (
	handler: McpRequestHandler,
	name: string,
	args: Record<string, unknown> = {},
): Promise<ToolResult> => {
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
	const body = (await response.json()) as {
		result?: ToolResult;
		error?: { code: number; message: string };
	};
	assert.ok(body.result, body.error?.message ?? "tool call failed");
	return body.result;
};
