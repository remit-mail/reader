import type { Client } from "./sign-in.js";
import type { ServeOptions } from "./stand-in.js";
import type { MailStore } from "./types.js";

/**
 * How a stand-in starts as a process of its own. `client` is how the names of its
 * two variables start, for example `GOOGLE_OAUTH` for `GOOGLE_OAUTH_CLIENT_ID`.
 */
export const optionsFromEnv = (
	client: string,
): ServeOptions & { client?: Client; mailStore?: MailStore } => {
	const {
		PORT,
		HOST,
		IMAP_PORT,
		SMTP_PORT,
		MAIL_STORE_HOST,
		MAIL_STORE_PORT,
		MAIL_STORE_PASSWORD,
		[`${client}_CLIENT_ID`]: id,
		[`${client}_CLIENT_SECRET`]: secret,
	} = process.env;
	return {
		...(PORT && { port: Number(PORT) }),
		...(HOST && { host: HOST }),
		...(IMAP_PORT && { imapPort: Number(IMAP_PORT) }),
		...(SMTP_PORT && { smtpPort: Number(SMTP_PORT) }),
		...(id && secret && { client: { id, secret } }),
		...(MAIL_STORE_HOST &&
			MAIL_STORE_PASSWORD && {
				mailStore: {
					host: MAIL_STORE_HOST,
					...(MAIL_STORE_PORT && { port: Number(MAIL_STORE_PORT) }),
					password: MAIL_STORE_PASSWORD,
				},
			}),
	};
};
