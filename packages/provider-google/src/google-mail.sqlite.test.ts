import { AccountService } from "@remit/domain-enums";
import { startFakeGoogle } from "@remit/fake-google";
import { describeProviderMail } from "@remit/imap-worker/test-helpers/provider-mail";
import { connectProvider } from "@remit/mail-oauth-service";
import { googlePlugin } from "./provider.js";

const PERSON = "ada@example.com";

describeProviderMail("Gmail", PERSON, async () => {
	const google = await startFakeGoogle();
	await google.addAccount({ email: PERSON });
	const { imap, smtp } = await google.mailServers();
	const listed = connectProvider(
		googlePlugin,
		{
			clientId: google.client.id,
			clientSecret: google.client.secret,
			redirectUri: "https://remit.example/callback",
			services: [AccountService.Mail],
		},
		{
			authorizationEndpoint: `${google.origin}/o/oauth2/v2/auth`,
			tokenEndpoint: `${google.origin}/token`,
			imapServer: imap,
			smtpServer: smtp,
		},
	);
	return { listed, standIn: google };
});
