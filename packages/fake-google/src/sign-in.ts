import { randomUUID } from "node:crypto";
import { ApiError, notCovered, SignInError } from "./errors.js";
import type { SignInAnswer } from "./types.js";

export interface Client {
	id: string;
	secret: string;
}

interface Account {
	email: string;
	id: string;
	/** Everything this person ever gave the client and didn't take back. */
	granted: Set<string>;
}

interface Grant {
	account: Account;
	scopes: string[];
}

interface Code extends Grant {
	redirectUri: string;
	offline: boolean;
	nonce?: string;
}

const ISSUER = "https://accounts.google.com";
const TOKEN_SECONDS = 3600;
const IDENTITY_SCOPES = ["openid", "email", "profile"];
const COVERED_PARAMETERS = [
	"client_id",
	"redirect_uri",
	"response_type",
	"scope",
	"state",
	"access_type",
	"prompt",
	"login_hint",
	"include_granted_scopes",
	"nonce",
];

const encoded = (value: unknown) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");

/** Google names the `email` permission by its long name once it is given. */
const asGranted = (scope: string) =>
	scope === "email" || scope === "profile"
		? `https://www.googleapis.com/auth/userinfo.${scope}`
		: scope;

export class SignIn {
	readonly #accounts = new Map<string, Account>();
	readonly #answers: SignInAnswer[] = [];
	readonly #codes = new Map<string, Code>();
	readonly #refreshTokens = new Map<string, Grant>();
	readonly #accessTokens = new Map<string, Grant & { until: number }>();

	constructor(
		readonly client: Client,
		readonly now: () => number,
	) {}

	addAccount(email: string, id: string) {
		this.#accounts.set(email, { email, id, granted: new Set() });
	}

	hasAccount(email: string) {
		return this.#accounts.has(email);
	}

	answerNext(answer: SignInAnswer) {
		this.#answers.push(answer);
	}

	accessTokenOf(email: string, scopes: string[]): string {
		return this.#accessToken({ account: this.#account(email), scopes })
			.access_token;
	}

	end(email: string) {
		this.#account(email).granted.clear();
		for (const tokens of [
			this.#codes,
			this.#refreshTokens,
			this.#accessTokens,
		]) {
			for (const [token, grant] of tokens) {
				if (grant.account.email === email) tokens.delete(token);
			}
		}
	}

	/** Google's consent page, with the person's answer already in. Returns where the browser goes. */
	authorize(query: URLSearchParams): string {
		for (const name of query.keys()) {
			if (!COVERED_PARAMETERS.includes(name)) {
				throw notCovered(`${name} at the sign-in`);
			}
		}
		if (query.get("client_id") !== this.client.id) {
			throw new SignInError(
				401,
				"invalid_client",
				"The OAuth client was not found.",
			);
		}
		const redirectUri = query.get("redirect_uri");
		const asked = (query.get("scope") ?? "").split(" ").filter(Boolean);
		if (
			!redirectUri ||
			asked.length === 0 ||
			query.get("response_type") !== "code"
		) {
			throw new SignInError(
				400,
				"invalid_request",
				"redirect_uri, scope and response_type=code are required.",
			);
		}
		const prompts = (query.get("prompt") ?? "").split(" ");
		if (prompts.includes("none")) throw notCovered("prompt=none");

		const back = new URL(redirectUri);
		const state = query.get("state");
		if (state !== null) back.searchParams.set("state", state);
		back.searchParams.set("iss", ISSUER);

		const answer = this.#answers.shift() ?? {};
		if (answer.refuse) {
			back.searchParams.set("error", "access_denied");
			return back.href;
		}

		const account = this.#whoSignsIn(answer, query.get("login_hint"));
		const consents =
			prompts.includes("consent") ||
			!asked.every((scope) => account.granted.has(scope));
		const given = asked.filter(
			(scope) =>
				!consents ||
				IDENTITY_SCOPES.includes(scope) ||
				!answer.untick?.includes(scope),
		);
		const earlier =
			query.get("include_granted_scopes") === "true" ? account.granted : [];
		const scopes = [...new Set([...given, ...earlier])];
		for (const scope of given) account.granted.add(scope);

		const code = `4/${randomUUID()}`;
		this.#codes.set(code, {
			account,
			scopes,
			redirectUri,
			offline:
				consents &&
				query.get("access_type") === "offline" &&
				!answer.withoutRefreshToken,
			nonce: query.get("nonce") ?? undefined,
		});
		back.searchParams.set("code", code);
		back.searchParams.set("scope", scopes.map(asGranted).join(" "));
		return back.href;
	}

	token(form: URLSearchParams) {
		if (
			form.get("client_id") !== this.client.id ||
			form.get("client_secret") !== this.client.secret
		) {
			throw new SignInError(401, "invalid_client", "Unauthorized");
		}
		const grantType = form.get("grant_type");
		if (grantType === "authorization_code") return this.#redeem(form);
		if (grantType === "refresh_token") return this.#refresh(form);
		throw new SignInError(
			400,
			"unsupported_grant_type",
			`Invalid grant_type: ${grantType}`,
		);
	}

	/** The address of the person whose token this is. */
	authorized(header: string | undefined, scopes: string[]): string {
		const grant = this.#accessTokens.get(
			header?.match(/^Bearer (.+)$/)?.[1] ?? "",
		);
		if (grant === undefined || grant.until <= this.now()) {
			throw new ApiError(
				401,
				"authError",
				"Invalid Credentials",
				"global",
				"Authorization",
			);
		}
		if (!scopes.some((scope) => grant.scopes.includes(scope))) {
			throw new ApiError(
				403,
				"insufficientPermissions",
				"Request had insufficient authentication scopes.",
			);
		}
		return grant.account.email;
	}

	#account(email: string): Account {
		const account = this.#accounts.get(email);
		if (account === undefined) throw new Error(`no account ${email}`);
		return account;
	}

	#whoSignsIn(answer: SignInAnswer, hint: string | null): Account {
		if (answer.account !== undefined) return this.#account(answer.account);
		const accounts = [...this.#accounts.values()];
		const hinted = accounts.find(({ email, id }) =>
			[email, id].includes(hint ?? ""),
		);
		const only = accounts.length === 1 ? accounts[0] : undefined;
		const account = hinted ?? only;
		if (account === undefined) {
			throw new Error("say who signs in with nextSignIn({ account })");
		}
		return account;
	}

	#redeem(form: URLSearchParams) {
		const code = form.get("code") ?? "";
		const grant = this.#codes.get(code);
		if (grant === undefined) {
			throw new SignInError(400, "invalid_grant", "Malformed auth code.");
		}
		if (form.get("redirect_uri") !== grant.redirectUri) {
			throw new SignInError(400, "redirect_uri_mismatch", "Bad Request");
		}
		this.#codes.delete(code);
		const { account, scopes, offline, nonce } = grant;
		return {
			...this.#accessToken({ account, scopes }),
			...(offline && {
				refresh_token: this.#refreshToken({ account, scopes }),
			}),
			...(scopes.includes("openid") && {
				id_token: this.#idToken(account, scopes, nonce),
			}),
		};
	}

	#refresh(form: URLSearchParams) {
		const grant = this.#refreshTokens.get(form.get("refresh_token") ?? "");
		if (grant === undefined) {
			throw new SignInError(
				400,
				"invalid_grant",
				"Token has been expired or revoked.",
			);
		}
		return this.#accessToken(grant);
	}

	#accessToken({ account, scopes }: Grant) {
		const token = `ya29.${randomUUID()}`;
		const until = this.now() + TOKEN_SECONDS * 1000;
		this.#accessTokens.set(token, { account, scopes, until });
		return {
			access_token: token,
			expires_in: TOKEN_SECONDS,
			scope: scopes.map(asGranted).join(" "),
			token_type: "Bearer",
		};
	}

	#refreshToken(grant: Grant) {
		const token = `1//${randomUUID()}`;
		this.#refreshTokens.set(token, grant);
		return token;
	}

	/** Its signature is no signature. */
	#idToken({ id, email }: Account, scopes: string[], nonce?: string) {
		const iat = Math.floor(this.now() / 1000);
		const claims = {
			iss: ISSUER,
			azp: this.client.id,
			aud: this.client.id,
			sub: id,
			...(scopes.includes("email") && { email, email_verified: true }),
			...(nonce !== undefined && { nonce }),
			iat,
			exp: iat + TOKEN_SECONDS,
		};
		return `${encoded({ alg: "RS256", typ: "JWT" })}.${encoded(claims)}.unsigned`;
	}
}
