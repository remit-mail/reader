import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { jsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	registerAccountReadTools,
	registerAccountTools,
} from "./account-tools.js";
import { withReadableRefusals } from "./api-refusal.js";
import { registerAttachmentTool } from "./attachment-tools.js";
import {
	MCP_ACCOUNT_SCOPE,
	MCP_ACTIONS_SCOPE,
	MCP_CALENDAR_SCOPE,
	MCP_OPERATOR_SCOPE,
	MCP_READ_SCOPE,
	MCP_RULES_SCOPE,
	MCP_SEND_SCOPE,
} from "./auth/scopes.js";
import { registerCalendarTools } from "./calendar-tools.js";
import { registerDeleteTools } from "./delete-tools.js";
import type { McpDeps } from "./deps.js";
import { registerAccountEraseTool, registerEraseTools } from "./erase-tools.js";
import { registerFilterTools } from "./filter-tools.js";
import { registerFolderTools } from "./folder-tools.js";
import {
	registerLabelReadTools,
	registerLabelWriteTools,
} from "./label-tools.js";
import {
	registerMailActionReadTools,
	registerMailActionWriteTools,
} from "./mail-action-tools.js";
import {
	MCP_ATTACHMENT_MAX_BYTES,
	registerMailTools,
	registerMessageDraftTool,
	registerOutboxReadTools,
} from "./mail-tools.js";
import { registerMoveTools } from "./move-tools.js";
import { registerOperatorTools } from "./operator-tools.js";
import { registerReadTools } from "./read-tools.js";
import { registerRescanTools } from "./rescan-tools.js";

export interface McpPrincipal {
	userId: string;
	scopes: readonly string[];
}

export type McpRequestHandler = (request: Request) => Promise<Response>;

const unusedJsonSchemaValidator: jsonSchemaValidator = {
	getValidator: () => {
		throw new Error(
			"JSON Schema validation is unused by this server: tools validate input with zod and declare no output schema",
		);
	},
};

const MCP_REQUEST_MAX_BYTES =
	Math.ceil(MCP_ATTACHMENT_MAX_BYTES / 3) * 4 + 64 * 1024;

const buildServer = (
	principal: McpPrincipal,
	deps: McpDeps,
	isOperator: boolean,
): McpServer => {
	const server = new McpServer(
		{ name: "remit-reader", version: "1.0.0" },
		{ jsonSchemaValidator: unusedJsonSchemaValidator },
	);
	if (principal.scopes.includes(MCP_READ_SCOPE)) {
		registerReadTools(server, deps, deriveAccountConfigId(principal.userId));
		registerAttachmentTool(
			server,
			deps,
			deriveAccountConfigId(principal.userId),
		);
		registerAccountReadTools(
			server,
			deps,
			deriveAccountConfigId(principal.userId),
		);
		registerLabelReadTools(
			server,
			deps,
			deriveAccountConfigId(principal.userId),
		);
		registerMailActionReadTools(
			server,
			deps,
			deriveAccountConfigId(principal.userId),
		);
	}
	if (principal.scopes.includes(MCP_RULES_SCOPE)) {
		registerFolderTools(server, deps, deriveAccountConfigId(principal.userId));
		registerLabelWriteTools(
			server,
			deps,
			deriveAccountConfigId(principal.userId),
		);
		registerFilterTools(server, deps, principal.userId);
		registerMoveTools(server, deps, principal.userId);
		registerRescanTools(server, deps, deriveAccountConfigId(principal.userId));
		registerDeleteTools(server, deps, deriveAccountConfigId(principal.userId));
	}
	if (principal.scopes.includes(MCP_ACTIONS_SCOPE)) {
		registerMailActionWriteTools(
			server,
			deps,
			deriveAccountConfigId(principal.userId),
			principal.userId,
		);
		registerEraseTools(server, deps, deriveAccountConfigId(principal.userId));
	}
	if (principal.scopes.includes(MCP_ACCOUNT_SCOPE)) {
		registerAccountTools(server, deps, principal.userId);
		registerAccountEraseTool(
			server,
			deps,
			deriveAccountConfigId(principal.userId),
		);
	}
	if (principal.scopes.includes(MCP_CALENDAR_SCOPE)) {
		registerCalendarTools(
			server,
			withReadableRefusals(deps.calendarClient(principal.userId)),
		);
	}
	if (
		principal.scopes.includes(MCP_READ_SCOPE) ||
		principal.scopes.includes(MCP_SEND_SCOPE)
	) {
		registerOutboxReadTools(
			server,
			deps,
			deriveAccountConfigId(principal.userId),
		);
	}
	if (
		principal.scopes.includes(MCP_READ_SCOPE) &&
		principal.scopes.includes(MCP_SEND_SCOPE)
	) {
		registerMessageDraftTool(
			server,
			deps,
			deriveAccountConfigId(principal.userId),
		);
	}
	if (principal.scopes.includes(MCP_SEND_SCOPE)) {
		registerMailTools(server, deps, deriveAccountConfigId(principal.userId));
	}
	if (principal.scopes.includes(MCP_OPERATOR_SCOPE) && isOperator) {
		registerOperatorTools(
			server,
			withReadableRefusals(deps.operatorClient(principal.userId)),
		);
	}
	return server;
};

export const createMcpHandler =
	(
		principal: McpPrincipal,
		deps: McpDeps,
		isOperator: boolean,
	): McpRequestHandler =>
	async (request) => {
		const server = buildServer(principal, deps, isOperator);
		const transport = new WebStandardStreamableHTTPServerTransport({
			sessionIdGenerator: undefined,
			enableJsonResponse: true,
			maxRequestBodySize: MCP_REQUEST_MAX_BYTES,
		});
		await server.connect(transport);
		return transport.handleRequest(request).finally(() => server.close());
	};
