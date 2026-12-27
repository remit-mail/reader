import assert from "node:assert/strict";
import { it } from "node:test";
import { AccountAuthType } from "@remit/domain-enums";
import { linkedProviderOf, signInProviderOf } from "./account-sign-in.js";

const { Oauth, Password } = AccountAuthType;

it("reads the mail with the sign-in, unless that is for the calendar alone", () => {
	const mail = { authType: Oauth, provider: "example" };
	const calendar = { authType: Password, provider: "example" };

	assert.equal(signInProviderOf(mail), "example");
	assert.equal(signInProviderOf(calendar), undefined);
	assert.equal(linkedProviderOf(calendar), "example");
});
