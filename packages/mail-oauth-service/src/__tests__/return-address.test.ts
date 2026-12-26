import assert from "node:assert/strict";
import { test } from "node:test";
import { AccountService } from "@remit/domain-enums";
import { type SignInOutcome, signInReturnUrl } from "../index.js";

const SETTINGS = "https://mail.example.com/settings/accounts";

const outcomes: [SignInOutcome, Record<string, string>][] = [
	[{ kind: "Connected", accountId: "a-1", missing: [] }, { connected: "a-1" }],
	[
		{
			kind: "Connected",
			accountId: "a-1",
			missing: [AccountService.Calendar],
		},
		{ connected: "a-1", missingServices: "Calendar" },
	],
	[{ kind: "Refused", code: "access_denied" }, { oauthError: "access_denied" }],
	[
		{
			kind: "ServicesMissing",
			email: "a+b@example.com",
			services: [AccountService.Mail, AccountService.Calendar],
		},
		{
			oauthError: "scope_not_granted",
			oauthEmail: "a+b@example.com",
			missingServices: "Mail,Calendar",
		},
	],
	[
		{ kind: "OtherMailbox", accountId: "a-1", email: "other@example.com" },
		{
			oauthError: "other_mailbox",
			oauthEmail: "other@example.com",
			accountId: "a-1",
		},
	],
];

for (const [outcome, query] of outcomes) {
	test(`${outcome.kind} goes back to the app with its provider`, () => {
		const url = new URL(signInReturnUrl(SETTINGS, "madeup", outcome));

		assert.equal(url.origin + url.pathname, SETTINGS);
		assert.deepEqual(Object.fromEntries(url.searchParams), {
			provider: "madeup",
			...query,
		});
	});
}
