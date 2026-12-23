/** An answer in the shape of Google's Calendar API errors. */
export class ApiError extends Error {
	constructor(
		readonly status: number,
		readonly reason: string,
		message: string,
		readonly domain = "global",
		readonly location?: string,
	) {
		super(message);
	}

	body() {
		const { reason, message, domain, location } = this;
		return {
			error: {
				errors: [{ domain, reason, message, ...(location && { location }) }],
				code: this.status,
				message,
			},
		};
	}
}

/** An answer in the shape of the OAuth 2.0 errors of the sign-in. */
export class SignInError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
	) {
		super(message);
	}

	body() {
		return { error: this.code, error_description: this.message };
	}
}

/** Google does this, the stand-in doesn't. 501 can't be mistaken for Google's answer. */
export const notCovered = (what: string) =>
	new ApiError(501, "notCovered", `The stand-in for Google has no ${what}.`);
