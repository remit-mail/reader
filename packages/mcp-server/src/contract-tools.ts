import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Client } from "@remit/api-http-client/client/index.js";
import {
	catalogues,
	type Tool,
	type ToolName,
} from "@remit/api-openapi-spec/mcp-tools";
import { OpenAPISpec } from "@remit/backend/api";
import { z } from "zod";
import { asJson } from "./tool-result.js";

/**
 * The tools that are their operation in the contract and nothing more. Their
 * name, texts, input and hints come from `typespec/`; every other tool is
 * written by hand in this package. So is one whose operation needs a
 * `confirmation`: these tools call the API past the check of the token door.
 */
const CONTRACT_TOOLS: readonly ToolName<"RemitImap.RemitApi">[] = [
	"list_labels",
	"create_label",
	"update_label",
	"list_calendars",
	"refresh_calendars",
	"create_calendar",
	"get_calendar",
	"update_calendar",
	"delete_calendar",
	"get_calendar_feed",
	"put_calendar_feed",
	"revoke_calendar_feed",
	"list_calendar_events",
	"create_calendar_event",
	"get_calendar_event",
	"update_calendar_event",
	"delete_calendar_event",
	"list_open_calendar_changes",
	"resolve_calendar_change",
	"list_calendar_free_busy",
	"list_calendar_tasks",
	"create_calendar_task",
	"get_calendar_task",
	"update_calendar_task",
	"delete_calendar_task",
	"list_calendar_suggestions",
	"list_message_calendar_suggestions",
	"accept_calendar_suggestion",
	"decline_calendar_suggestion",
	"dismiss_calendar_suggestion",
	"reopen_calendar_suggestion",
	"list_vip_suggestions",
	"list_quarantine",
	"create_export",
	"get_export",
	"get_config",
	"export_config",
	"import_config",
	"get_user_settings",
	"update_user_settings",
	"clear_classification_provider",
	"test_classification_provider",
	"create_account",
	"test_connection",
	"update_account",
	"trigger_sync",
	"get_sync_status",
	"get_classification_default",
	"set_classification_default",
	"clear_classification_default",
	"get_tenant_settings",
	"update_tenant_settings",
	"clear_tenant_classification",
	"list_people",
	"list_audit",
	"invite_person",
	"revoke_invite",
	"disable_person",
	"enable_person",
	"sign_out_person",
	"reset_person_factors",
];

/** The fields of an answer that only the app has a use for. */
const APP_ONLY: Partial<Record<string, readonly string[]>> = {
	list_calendar_free_busy: ["events"],
};

const operationOf = ({ binding }: Tool): Record<string, unknown> => {
	const path: Record<string, unknown> = {
		...OpenAPISpec.paths?.[binding.path],
	};
	return Object(path[binding.method.toLowerCase()]);
};

/** The permissions the contract asks for; an operation with two needs both. */
const scopesOf = (tool: Tool): string[] =>
	String(operationOf(tool)["x-remit-scope"]).split(" ");

/** A tool without the inputs that are an answer of the person, not of an assistant. */
const withoutPersonOnly = (tool: Tool): Tool => {
	const personOnly = Object(operationOf(tool)["x-remit-person-only"]);
	const { properties } = tool.inputSchema;
	return {
		...tool,
		inputSchema: {
			...tool.inputSchema,
			properties: Object.fromEntries(
				Object.entries(properties).filter(
					([name]) => !Object.hasOwn(personOnly, name),
				),
			),
		},
	};
};

/**
 * Checks a call against the schema of the contract, and shows the assistant
 * that schema word for word. The arguments go on as they came: filling in a
 * default would write a field the assistant never mentioned.
 */
const inputOf = ({ inputSchema }: Tool) => {
	const contract = z.fromJSONSchema(
		inputSchema as z.core.JSONSchema.JSONSchema,
	);
	return z
		.looseObject({})
		.superRefine((args, context) => {
			for (const issue of contract.safeParse(args).error?.issues ?? []) {
				context.addIssue({ ...issue });
			}
		})
		.meta({ ...inputSchema });
};

/** An answer without the fields that an assistant has no use for. */
const withoutAppOnly = ({ name }: Tool, answer: unknown): unknown => {
	const appOnly = APP_ONLY[name];
	if (!appOnly) return answer;
	return Object.fromEntries(
		Object.entries(Object(answer)).filter(
			([field]) => !appOnly.includes(field),
		),
	);
};

const requestOf = ({ binding }: Tool, given: Record<string, unknown>) => {
	const args = { ...given, ...binding.fixedInputs };
	const pick = (names: readonly string[]) =>
		Object.fromEntries(
			names
				.filter((name) => args[name] !== undefined)
				.map((name) => [binding.wireNames?.[name] ?? name, args[name]]),
		);
	return {
		method: binding.method,
		url: binding.path,
		path: pick(binding.pathParameters),
		query: pick(binding.queryParameters),
		headers: {
			...pick(binding.headerParameters),
			"Content-Type": "application/json",
		},
		body:
			binding.bodyProperties.length > 0
				? pick(binding.bodyProperties)
				: undefined,
	};
};

const contractTools = catalogues["RemitImap.RemitApi"].tools
	.filter(({ name }) => CONTRACT_TOOLS.includes(name))
	.map(withoutPersonOnly)
	.map((tool) => ({
		tool,
		scopes: scopesOf(tool),
		inputSchema: inputOf(tool),
	}));

export const registerContractTools = (
	server: McpServer,
	client: Client,
	granted: readonly string[],
): void => {
	for (const { tool, scopes, inputSchema } of contractTools) {
		if (!scopes.every((scope) => granted.includes(scope))) continue;
		server.registerTool(
			tool.name,
			{
				description: tool.description,
				annotations: tool.annotations,
				inputSchema,
			},
			async (args) => {
				const { data } = await client.request({
					...requestOf(tool, args),
					throwOnError: true,
				});
				return asJson(withoutAppOnly(tool, data ?? null));
			},
		);
	}
};
