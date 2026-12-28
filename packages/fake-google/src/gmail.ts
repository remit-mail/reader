import type { MailDialect, Refusal } from "@remit/fake-provider";

const refusal = (answer: string): Refusal => ({
	challenge: Buffer.from('{"status":"400"}').toString("base64"),
	answer,
});

/** How Gmail's IMAP and SMTP server speak. */
export const GMAIL: MailDialect = {
	greetings: { imap: "Gimap ready", smtp: "smtp.gmail.com ESMTP" },
	welcome: "235 2.7.0 Accepted",
	scopes: {
		imap: "https://mail.google.com/",
		smtp: "https://mail.google.com/",
	},
	refusals: {
		imap: refusal("[AUTHENTICATIONFAILED] Invalid credentials"),
		smtp: refusal("535 5.7.8 Username and Password not accepted"),
	},
	sentFolder: "[Gmail]/Sent Mail",
	copyOf: (account, content) =>
		[
			`Return-Path: <${account}>\r\n`,
			"Received: from remit.example by smtp.gmail.com with ESMTPSA\r\n",
			content,
		].join(""),
};
