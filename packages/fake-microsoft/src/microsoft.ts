import { randomUUID } from "node:crypto";
import {
	type Answer,
	type Client,
	type HttpRequest,
	Mail,
	type MailDialect,
	StandIn,
} from "@remit/fake-provider";
import { notCovered, SignInError } from "./errors.js";
import { SignIn } from "./sign-in.js";
import type { Controls, MailServers, MailStore } from "./types.js";

const OUTLOOK = "https://outlook.office.com";
const SIGN_IN = "/common/oauth2/v2.0";

/** The mail as it came in, but with a Message-ID of Microsoft's own. */
const withOwnMessageId = (content: string): string => {
	const own = `<${randomUUID()}@EURP190MB0001.EURP190.PROD.OUTLOOK.COM>`;
	return content.replace(
		/^Message-ID:(.*)$/im,
		`Message-ID: ${own}\r\nX-Microsoft-Original-Message-ID:$1`,
	);
};

export class Microsoft extends StandIn {
	readonly signIn: SignIn;
	readonly mail: Mail;
	readonly #off = new Set<string>();
	readonly #withoutCopies = new Set<string>();

	constructor(client: Client, mailStore?: MailStore) {
		super();
		this.signIn = new SignIn(client, this.now);
		this.mail = new Mail(this.signIn, this.#dialect, mailStore);
	}

	readonly controls: Controls = {
		...this.sharedControls,
		addAccount: (account) => this.signIn.add(account),
		switchServer: (account, server, isOn) => {
			const name = `${server} ${account}`;
			if (isOn) this.#off.delete(name);
			else this.#off.add(name);
		},
		saveSentCopies: (account, isOn) => {
			if (isOn) this.#withoutCopies.delete(account);
			else this.#withoutCopies.add(account);
		},
	};

	/** https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth */
	readonly #dialect: MailDialect = {
		greetings: {
			imap: "The Microsoft Exchange IMAP4 service is ready.",
			smtp: "smtp.office365.com Microsoft ESMTP MAIL Service ready",
		},
		welcome: "235 2.7.0 Authentication successful",
		scopes: {
			imap: `${OUTLOOK}/IMAP.AccessAsUser.All`,
			smtp: `${OUTLOOK}/SMTP.Send`,
		},
		refusals: {
			imap: { answer: "AUTHENTICATE failed." },
			smtp: { answer: "535 5.7.3 Authentication unsuccessful" },
		},
		sentFolder: "Sent Items",
		ignoresHeaderSearch: true,
		refuses: (account: string, server: keyof MailServers) => {
			if (!this.#off.has(`${server} ${account}`)) return undefined;
			return {
				answer:
					server === "imap"
						? "AUTHENTICATE failed."
						: "535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Tenant. Visit https://aka.ms/smtp_auth_disabled for more information.",
			};
		},
		refusesMail: (account, sender) =>
			sender.toLowerCase() === account.toLowerCase()
				? undefined
				: "550 5.7.60 SMTP; Client does not have permissions to send as this sender",
		copyOf: (_account, content) => withOwnMessageId(content),
		filesCopy: (account) => !this.#withoutCopies.has(account),
	};

	answer({ method, path, query, body }: HttpRequest): Answer {
		if (method === "GET" && path === `${SIGN_IN}/authorize`) {
			return { status: 302, location: this.signIn.authorize(query) };
		}
		if (method === "POST" && path === `${SIGN_IN}/token`) {
			const tokens = this.signIn.token(new URLSearchParams(body));
			return { status: 200, body: tokens };
		}
		throw notCovered(`${method} ${path}`);
	}

	refusal(_path: string, status: number, reason: string) {
		return new SignInError(status, reason, 0, reason);
	}
}
