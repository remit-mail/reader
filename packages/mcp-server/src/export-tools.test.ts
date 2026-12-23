import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { createMockStorageService } from "@remit/storage-service";
import { MCP_ACCOUNT_SCOPE, MCP_READ_SCOPE } from "./auth/scopes.js";
import type { McpDeps } from "./deps.js";
import { createMcpHandler } from "./server.js";

const OWNER = "mcp-export-owner";
const OBJECT_KEY = `exports/${deriveAccountConfigId(OWNER)}/job/export.zip`;

const deps = {
	client: {
		accountExportRequest: {
			get: async () => ({
				accountExportRequestId: "job",
				accountConfigId: deriveAccountConfigId(OWNER),
				userId: OWNER,
				state: "Ready",
				objectKey: OBJECT_KEY,
			}),
		},
		storage: createMockStorageService(),
	},
} as unknown as McpDeps;

const getExport = async (userId: string, scope: string) => {
	const response = await createMcpHandler(
		{ userId, scopes: [scope] },
		deps,
		false,
	)(
		new Request("http://reader.test/mcp", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "get_export", arguments: { exportId: "job" } },
			}),
		}),
	);
	return (await response.json()).result;
};

describe("get_export", () => {
	it("gives the owner the state and the link", async () => {
		const result = await getExport(OWNER, MCP_READ_SCOPE);
		const { state, downloadUrl } = JSON.parse(result.content[0].text);
		assert.equal(state, "Ready");
		assert.ok(downloadUrl.includes(OBJECT_KEY));
	});

	it("gives another person nothing", async () => {
		const result = await getExport("mcp-export-stranger", MCP_READ_SCOPE);
		assert.equal(result.isError, true);
		assert.doesNotMatch(result.content[0].text, /exports\//);
	});

	it("needs the permission to read mail", async () => {
		const result = await getExport(OWNER, MCP_ACCOUNT_SCOPE);
		assert.equal(result.isError, true);
	});
});
