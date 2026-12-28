import assert from "node:assert/strict";
import { it } from "node:test";
import { providerPlugins } from "@remit/backend/provider-plugins";
import { signInProvidersOf } from "@remit/backend/sign-in";
import { AccountService } from "@remit/domain-enums";
import { connectProvider } from "@remit/mail-oauth-service";

it("shows every provider with its logo and the mail servers it is for", () => {
	const shown = signInProvidersOf(
		providerPlugins.map((plugin) =>
			connectProvider(plugin, {
				clientId: "client.apps.googleusercontent.com",
				clientSecret: "secret",
				redirectUri: "https://remit.example/callback",
				services: Object.values(AccountService),
			}),
		),
	);

	assert.deepEqual(
		shown.map(({ key, services }) => [key, services]),
		[
			["microsoft", ["Mail", "Calendar"]],
			["google", ["Mail", "Calendar"]],
		],
	);
	for (const { look, imapHosts } of shown) {
		assert.match(look.logo, /^<svg .*<\/svg>$/);
		assert.notDeepEqual(imapHosts, []);
	}
});
