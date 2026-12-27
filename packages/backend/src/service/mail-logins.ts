import type { TestConnectionResponse } from "@remit/api-openapi-types";
import type { AccountItem } from "@remit/data-ports";
import {
	type MailCredentials,
	testImapConnection,
} from "@remit/mailbox-service";
import { verifySmtpConnection } from "@remit/smtp-service";
import type { MailTransports } from "./create-remit-client.js";

/** Logs in once at the IMAP server of an account, and at its SMTP server when it sends. */
export const testMailLogins = async (
	mailTransports: MailTransports,
	account: Pick<
		AccountItem,
		| "username"
		| "imapHost"
		| "imapPort"
		| "imapTls"
		| "imapStartTls"
		| "smtpEnabled"
		| "smtpHost"
		| "smtpPort"
		| "smtpTls"
		| "smtpStartTls"
		| "smtpUsername"
	>,
	credentials: MailCredentials,
): Promise<TestConnectionResponse> => {
	const [imap, smtp] = await Promise.all([
		testImapConnection(
			{
				host: account.imapHost,
				port: account.imapPort,
				secure: account.imapTls,
				startTls: account.imapStartTls,
				user: account.username,
				credentials,
			},
			mailTransports.imap(account.imapHost, account.imapTls),
		),
		account.smtpEnabled
			? verifySmtpConnection({
					host: account.smtpHost ?? "",
					port: account.smtpPort ?? 587,
					secure: account.smtpTls ?? false,
					startTls: account.smtpStartTls,
					user: account.smtpUsername || account.username,
					credentials,
					getSocket: mailTransports.smtp,
				})
			: undefined,
	]);
	return {
		imapSuccess: imap.success,
		...(!imap.success && { imapError: imap.error }),
		smtpSuccess: smtp?.success,
		...(smtp && !smtp.success && { smtpError: smtp.error }),
	};
};
