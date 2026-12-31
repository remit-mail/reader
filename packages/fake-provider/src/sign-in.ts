import { randomUUID } from "node:crypto";
import type { SignInAnswer } from "./types.js";

export interface Client {
	id: string;
	secret: string;
}

export interface Account {
	email: string;
	id: string;
	/** Everything this person ever gave the client and didn't take back. */
	granted: Set<string>;
}

export interface Grant {
	account: Account;
	scopes: string[];
}

export interface Code extends Grant {
	redirectUri: string;
	offline: boolean;
	nonce?: string;
	/** On the provider's clock. */
	until?: number;
}

/** The accounts of a provider, who signs in, and the tokens that are out. */
export abstract class SignIn<Answer extends SignInAnswer = SignInAnswer> {
	readonly #accounts = new Map<string, Account>();
	readonly #answers: Answer[] = [];
	protected readonly codes = new Map<string, Code>();
	protected readonly refreshTokens = new Map<
		string,
		Grant & { until?: number }
	>();
	readonly #accessTokens = new Map<string, Grant & { until: number }>();

	constructor(
		readonly client: Client,
		readonly now: () => number,
	) {}

	/** The consent page, with the person's answer already in. Returns where the browser goes. */
	abstract authorize(query: URLSearchParams): string;
	abstract token(form: URLSearchParams): object;

	addAccount(email: string, id: string) {
		this.#accounts.set(email, { email, id, granted: new Set() });
	}

	hasAccount(email: string) {
		return this.#accounts.has(email);
	}

	answerNext(answer: Answer) {
		this.#answers.push(answer);
	}

	end(email: string) {
		this.account(email).granted.clear();
		for (const tokens of [this.codes, this.refreshTokens, this.#accessTokens]) {
			for (const [token, grant] of tokens) {
				if (grant.account.email === email) tokens.delete(token);
			}
		}
	}

	/** What an access token gives, while it is good. */
	grantOf(authorization = ""): (Grant & { until: number }) | undefined {
		const token = authorization.match(/^Bearer (.+)$/)?.[1] ?? "";
		const grant = this.#accessTokens.get(token);
		return grant && grant.until > this.now() ? grant : undefined;
	}

	protected account(email: string): Account {
		const account = this.#accounts.get(email);
		if (account === undefined) throw new Error(`no account ${email}`);
		return account;
	}

	protected nextAnswer(): Partial<Answer> {
		return this.#answers.shift() ?? {};
	}

	protected whoSignsIn(
		{ account: said }: SignInAnswer,
		hint: string | null,
	): Account {
		if (said !== undefined) return this.account(said);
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

	protected isClient(form: URLSearchParams): boolean {
		return (
			form.get("client_id") === this.client.id &&
			form.get("client_secret") === this.client.secret
		);
	}

	protected newAccessToken(grant: Grant, prefix: string, seconds: number) {
		const token = `${prefix}${randomUUID()}`;
		const until = this.now() + seconds * 1000;
		this.#accessTokens.set(token, { ...grant, until });
		return token;
	}
}

const encoded = (value: unknown) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");

/** An ID token. Its signature is no signature. */
export const unsignedToken = (claims: object): string =>
	`${encoded({ alg: "RS256", typ: "JWT" })}.${encoded(claims)}.unsigned`;
