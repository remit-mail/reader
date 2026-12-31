import { randomUUID } from "node:crypto";
import { ProviderError } from "@remit/fake-provider";

/**
 * An answer in the shape of the errors of Microsoft's sign-in:
 * https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow#error-response-1
 * The numbers are in
 * https://learn.microsoft.com/en-us/entra/identity-platform/reference-error-codes
 */
export class SignInError extends ProviderError {
	constructor(
		status: number,
		readonly code: string,
		readonly number: number,
		message: string,
	) {
		super(status, message);
	}

	body() {
		return {
			error: this.code,
			error_description: `AADSTS${this.number}: ${this.message}`,
			error_codes: [this.number],
			timestamp: `${new Date().toISOString().replace("T", " ").slice(0, 19)}Z`,
			trace_id: randomUUID(),
			correlation_id: randomUUID(),
		};
	}
}

/** Microsoft does this, the stand-in doesn't. 501 can't be mistaken for Microsoft's answer. */
export const notCovered = (what: string) =>
	new SignInError(
		501,
		"not_covered",
		0,
		`The stand-in for Microsoft has no ${what}.`,
	);

/**
 * An answer in the shape of the errors of Microsoft Graph:
 * https://learn.microsoft.com/en-us/graph/errors
 */
export class GraphError extends ProviderError {
	constructor(
		status: number,
		readonly code: string,
		message: string,
	) {
		super(status, message);
	}

	body() {
		const { code, message } = this;
		return {
			error: {
				code,
				message,
				innerError: {
					date: new Date().toISOString().slice(0, 19),
					"request-id": randomUUID(),
					"client-request-id": randomUUID(),
				},
			},
		};
	}
}
