import type { AccountItem } from "./types.js";

export type MailServers = Pick<
	AccountItem,
	"imapHost" | "imapPort" | "imapTls" | "smtpHost" | "smtpPort" | "smtpTls"
>;

const isSameHost = (a: string, b: string): boolean =>
	a.trim().toLowerCase() === b.trim().toLowerCase();

export type SmtpLogin = Pick<
	AccountItem,
	"username" | "smtpHost" | "smtpUsername"
>;

export const smtpLoginOf = ({
	username,
	smtpUsername,
}: Pick<SmtpLogin, "username" | "smtpUsername">): string =>
	smtpUsername.trim() || username;

/**
 * Whether the account has another login for sending mail than for reading it.
 * With sending turned off too, so that sending works once it is turned on.
 */
export const sendsWithOwnLogin = (account: SmtpLogin): boolean =>
	account.smtpHost.trim() !== "" && smtpLoginOf(account) !== account.username;

/**
 * Which servers become another one, by what a connection is opened with. That
 * leaves STARTTLS out: the server decides it. Taking the SMTP server away puts
 * no other one in its place.
 */
export const changedServers = (
	current: MailServers,
	next: MailServers,
): { imap: boolean; smtp: boolean } => ({
	imap:
		!isSameHost(current.imapHost, next.imapHost) ||
		current.imapPort !== next.imapPort ||
		current.imapTls !== next.imapTls,
	smtp:
		next.smtpHost.trim() !== "" &&
		(!isSameHost(current.smtpHost, next.smtpHost) ||
			current.smtpPort !== next.smtpPort ||
			current.smtpTls !== next.smtpTls),
});
