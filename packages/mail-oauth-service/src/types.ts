export type RefreshError =
	| { kind: "reauth-required"; code: string } // the sign-in ended
	| { kind: "transient"; code: string } // network, 5xx, 429
	| { kind: "config"; code: string }; // the operator's client is missing or refused

export class RefreshTokenError extends Error {
	constructor(public readonly error: RefreshError) {
		super(`OAuth refresh failed: ${error.kind} (${error.code})`);
		this.name = "RefreshTokenError";
	}
}
