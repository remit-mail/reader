import {
	getNotToolReason,
	getToolEffect,
} from "@kattebak/typespec-mcp-emitter";
import { getDoc } from "@typespec/compiler";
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

/**
 * Fails the build on an operation that doesn't say what it is for or what it
 * needs. The reason of `@notTool` goes into the OpenAPI document, because the
 * server refuses such an operation to a token.
 */
export function $onValidate(program) {
	const [services] = getAllHttpServices(program);
	for (const { operation, verb } of services.flatMap((s) => s.operations)) {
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

		const effect =
			getToolEffect(program, operation) ??
			(verb === "get" ? "Read" : "Destroy");
		if (scopes.every((scope) => scope === "mail:read") && effect !== "Read") {
			refuse("changes something, so the permission mail:read can't allow it.");
		}
	}
}
