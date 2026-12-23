import {
	getNotToolReason,
	getToolEffect,
} from "@kattebak/typespec-mcp-emitter";
import { getDoc, navigateType } from "@typespec/compiler";
import { getAllHttpServices } from "@typespec/http";
import { getExtensions, setExtension } from "@typespec/openapi";

const SCOPES = [
	"mail:read",
	"mail:rules",
	"mail:actions",
	"mail:send",
	"account",
	"calendar",
	"operator",
];

// The Rust generator exports no way to read its marks.
const hasMark = (type, name) =>
	type?.decorators.some(({ definition }) => definition?.name === name) ?? false;

/**
 * Fails the build on an operation that lacks a name, a permission, a description or a mark.
 *
 * The reason of `@notTool` goes into the OpenAPI document, because the server
 * refuses such an operation to a token.
 */
export function $onValidate(program) {
	const [services] = getAllHttpServices(program);
	for (const { operation, verb, responses } of services.flatMap(
		(s) => s.operations,
	)) {
		const refuse = (message) =>
			program.reportDiagnostic({
				code: "remit/require-marks",
				severity: "error",
				message: `${operation.name} ${message}`,
				target: operation,
			});

		if (!getDoc(program, operation)) refuse("has no @doc.");

		const notTool = getNotToolReason(program, operation);
		if (notTool) {
			setExtension(program, operation, "x-remit-not-tool", notTool);
		}

		// A space between two permissions asks for both, as in an OAuth `scope`.
		const scopes = String(
			getExtensions(program, operation).get("x-remit-scope"),
		).split(" ");
		if (!scopes.every((scope) => SCOPES.includes(scope))) {
			refuse(
				`needs @extension("x-remit-scope", ...) with one or more of: ${SCOPES.join(" ")}.`,
			);
		}

		const marked = getToolEffect(program, operation);
		const effect = marked ?? (verb === "get" ? "Read" : "Destroy");
		if (scopes.every((scope) => scope === "mail:read") && effect !== "Read") {
			refuse("changes something, so the permission mail:read can't allow it.");
		}

		if (notTool) continue;

		if (!marked && verb !== "get") {
			refuse("needs a @toolEffect, because it isn't a GET.");
		}

		const isCommand = ![
			operation,
			operation.interface,
			operation.namespace,
		].some((type) => hasMark(type, "@notCommand"));
		if (!isCommand) continue;

		if (!hasMark(operation, "@commandName")) {
			refuse("needs a @commandName, or a @notCommand with the reason.");
		}

		const modelProperty = (property) => {
			const isTime = /(At|[Dd]ate)$/.test(property.name);
			if (!isTime || property.type.name !== "int64") return;
			if (hasMark(property, "@unixTime")) return;
			refuse(
				`answers with the time ${property.name}, which needs a @unixTime.`,
			);
		};
		for (const { body } of responses.flatMap((r) => r.responses)) {
			if (body) navigateType(body.type, { modelProperty }, {});
		}
	}
}
