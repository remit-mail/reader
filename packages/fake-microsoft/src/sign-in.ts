import { randomUUID } from "node:crypto";
import {
	type Account,
	SignIn as BaseSignIn,
	type Code,
	unsignedToken,
} from "@remit/fake-provider";
import { notCovered, SignInError } from "./errors.js";
import type { MicrosoftAccount, SignInAnswer } from "./types.js";

const MINUTE = 60;
const CODE_SECONDS = MINUTE;
const TOKEN_SECONDS = 3599;
const REFRESH_TOKEN_SECONDS = 90 * 24 * 60 * MINUTE;

/** The organisation that every personal account is in. */
const PERSONAL = "9188040d-6c67-4c5b-b112-36a304b66dad";
const ORGANISATION = "5f0a2c1e-7d3b-4c58-9a46-2b8e6d1f0c37";

const IDENTITY_SCOPES = ["openid", "email", "profile", "offline_access"];
const GRAPH = "https://graph.microsoft.com";
const RESOURCES = [GRAPH, "https://outlook.office.com"];

const COVERED_PARAMETERS = [
	"client_id",
	"redirect_uri",
	"response_type",
	"scope",
	"state",
	"prompt",
	"login_hint",
	"nonce",
];

/** Whose API a permission is for. One without an address is for Microsoft Graph. */
const resourceOf = (scope: string): string =>
	scope.includes("://") ? new URL(scope).origin : GRAPH;

const scopesOf = (parameters: URLSearchParams) => {
	const all = (parameters.get("scope") ?? "").split(" ").filter(Boolean);
	if (all.length === 0) throw notCovered("request without a scope");
	const forApis = all.filter((scope) => !IDENTITY_SCOPES.includes(scope));
	const unknown = forApis.find(
		(scope) => !RESOURCES.includes(resourceOf(scope)),
	);
	if (unknown !== undefined) {
		throw new SignInError(
			400,
			"invalid_scope",
			70011,
			`The provided value for the input parameter 'scope' isn't valid. The scope '${unknown}' doesn't exist.`,
		);
	}
	return { all, forApis };
};

export class SignIn extends BaseSignIn<SignInAnswer> {
	readonly #profiles = new Map<string, MicrosoftAccount>();

	add(account: MicrosoftAccount) {
		this.addAccount(account.email, account.id ?? randomUUID());
		this.#profiles.set(account.email, account);
	}

	authorize(query: URLSearchParams): string {
		for (const name of query.keys()) {
			if (!COVERED_PARAMETERS.includes(name)) {
				throw notCovered(`${name} at the sign-in`);
			}
		}
		if (query.get("client_id") !== this.client.id) {
			throw this.#unknownClient();
		}
		const redirectUri = query.get("redirect_uri");
		if (!redirectUri || query.get("response_type") !== "code") {
			throw new SignInError(
				400,
				"invalid_request",
				900144,
				"The request must contain redirect_uri and response_type=code.",
			);
		}
		if (query.get("prompt") === "none") throw notCovered("prompt=none");
		const { all } = scopesOf(query);

		const back = new URL(redirectUri);
		const state = query.get("state");
		if (state !== null) back.searchParams.set("state", state);

		const answer = this.nextAnswer();
		if (answer.refuse) {
			back.searchParams.set("error", "access_denied");
			back.searchParams.set(
				"error_description",
				"the user canceled the authentication",
			);
			return back.href;
		}

		const account = this.whoSignsIn(answer, query.get("login_hint"));
		for (const scope of all) {
			if (!answer.withhold?.includes(scope)) account.granted.add(scope);
		}
		const code = `M.C5_BAY.2.U.${randomUUID()}`;
		this.codes.set(code, {
			account,
			scopes: all,
			redirectUri,
			offline: all.includes("offline_access"),
			nonce: query.get("nonce") ?? undefined,
			until: this.now() + CODE_SECONDS * 1000,
		});
		back.searchParams.set("code", code);
		return back.href;
	}

	token(form: URLSearchParams) {
		if (form.get("client_id") !== this.client.id) throw this.#unknownClient();
		if (!this.isClient(form)) {
			throw new SignInError(
				401,
				"invalid_client",
				7000215,
				"Invalid client secret provided.",
			);
		}
		const grantType = form.get("grant_type");
		if (grantType === "authorization_code") return this.#redeem(form);
		if (grantType === "refresh_token") return this.#refresh(form);
		throw new SignInError(
			400,
			"unsupported_grant_type",
			70003,
			`The app requested an unsupported grant type '${grantType}'.`,
		);
	}

	/** What a sign-in for the calendar gives, without the page. */
	accessTokenOf(email: string, scopes: string[]): string {
		const account = this.account(email);
		for (const scope of scopes) account.granted.add(scope);
		return this.newAccessToken({ account, scopes }, "EwB4A8l6", TOKEN_SECONDS);
	}

	#unknownClient() {
		return new SignInError(
			400,
			"unauthorized_client",
			700016,
			"The application wasn't found in the directory.",
		);
	}

	#redeem(form: URLSearchParams) {
		const given = form.get("code") ?? "";
		const code = this.codes.get(given);
		if (code?.until === undefined || code.until <= this.now()) {
			throw new SignInError(
				400,
				"invalid_grant",
				70000,
				"The provided value for the 'code' parameter isn't valid, or it has expired.",
			);
		}
		if (form.get("redirect_uri") !== code.redirectUri) {
			throw new SignInError(
				400,
				"invalid_grant",
				50011,
				"The reply address doesn't match the one of the authorization request.",
			);
		}
		const tokens = this.#tokens(form, code, code.offline);
		this.codes.delete(given);
		return tokens;
	}

	/**
	 * A refresh token is for everything that the person gave, whatever it was
	 * issued with. It is replaced at every use, and the old one goes on working:
	 * https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens
	 */
	#refresh(form: URLSearchParams) {
		const grant = this.refreshTokens.get(form.get("refresh_token") ?? "");
		if (grant?.until === undefined || grant.until <= this.now()) {
			throw new SignInError(
				400,
				"invalid_grant",
				grant ? 700082 : 70008,
				"The refresh token has expired or was revoked.",
			);
		}
		return this.#tokens(form, grant, true);
	}

	/** One access token, which is for one API. */
	#tokens(
		form: URLSearchParams,
		{ account, nonce }: Pick<Code, "account" | "nonce">,
		offline: boolean,
	) {
		const { all: asked, forApis: scopes } = scopesOf(form);
		if (new Set(scopes.map(resourceOf)).size > 1) {
			throw new SignInError(
				400,
				"invalid_request",
				28000,
				"The input parameter scope isn't valid because it contains more than one resource.",
			);
		}
		if (!asked.every((scope) => account.granted.has(scope))) {
			throw new SignInError(
				400,
				"invalid_grant",
				65001,
				"The user or administrator hasn't consented to use the application.",
			);
		}
		return {
			token_type: "Bearer",
			scope: scopes.join(" "),
			expires_in: TOKEN_SECONDS,
			access_token: this.newAccessToken(
				{ account, scopes },
				"EwB4A8l6",
				TOKEN_SECONDS,
			),
			...(offline && { refresh_token: this.#refreshToken(account) }),
			...(asked.includes("openid") && {
				id_token: this.#idToken(account, asked, nonce),
			}),
		};
	}

	#refreshToken(account: Account) {
		const token = `M.C5_BAY.0.U.-${randomUUID()}`;
		const until = this.now() + REFRESH_TOKEN_SECONDS * 1000;
		this.refreshTokens.set(token, { account, scopes: [], until });
		return token;
	}

	/** https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference */
	#idToken({ id, email }: Account, scopes: string[], nonce?: string) {
		const { isPersonal, userName = email } = this.#profiles.get(email) ?? {};
		const iat = Math.floor(this.now() / 1000);
		const tid = isPersonal ? PERSONAL : ORGANISATION;
		return unsignedToken({
			ver: "2.0",
			iss: `https://login.microsoftonline.com/${tid}/v2.0`,
			sub: `for-this-client-${id}`,
			aud: this.client.id,
			tid,
			...(scopes.includes("profile") && {
				oid: id,
				preferred_username: userName,
			}),
			...(scopes.includes("email") && { email }),
			...(nonce !== undefined && { nonce }),
			iat,
			nbf: iat,
			exp: iat + TOKEN_SECONDS,
		});
	}
}
