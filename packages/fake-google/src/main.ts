import { startFakeGoogle } from "./index.js";

const {
	PORT,
	HOST,
	GOOGLE_OAUTH_CLIENT_ID,
	GOOGLE_OAUTH_CLIENT_SECRET,
	IMAP_PORT,
	SMTP_PORT,
	MAIL_STORE_HOST,
	MAIL_STORE_PASSWORD,
	ACCOUNT,
} = process.env;

const google = await startFakeGoogle({
	...(PORT && { port: Number(PORT) }),
	...(HOST && { host: HOST }),
	...(GOOGLE_OAUTH_CLIENT_ID &&
		GOOGLE_OAUTH_CLIENT_SECRET && {
			client: {
				id: GOOGLE_OAUTH_CLIENT_ID,
				secret: GOOGLE_OAUTH_CLIENT_SECRET,
			},
		}),
	...(IMAP_PORT && { imapPort: Number(IMAP_PORT) }),
	...(SMTP_PORT && { smtpPort: Number(SMTP_PORT) }),
	...(MAIL_STORE_HOST &&
		MAIL_STORE_PASSWORD && {
			mailStore: { host: MAIL_STORE_HOST, password: MAIL_STORE_PASSWORD },
		}),
});
if (ACCOUNT) {
	// The same id every time, so that after a restart it is still the same person.
	await google.addAccount({ email: ACCOUNT, id: "100000000000000000001" });
}
process.stdout.write(`${google.origin}\n`);
