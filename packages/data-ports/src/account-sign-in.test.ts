import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AccountAuthType } from "@remit/domain-enums";
import {
	linkedProviderOf,
	shownAuthType,
	signInFieldsFor,
	signInProviderOf,
} from "./account-sign-in.js";

const { Oauth, OauthMicrosoft, Password } = AccountAuthType;

describe("how an account signs in", () => {
	it("is the same for both forms of a Microsoft account", () => {
		for (const account of [
			{ authType: OauthMicrosoft, provider: "" },
			{ authType: Oauth, provider: "microsoft" },
		]) {
			assert.equal(signInProviderOf(account), "microsoft");
			assert.equal(shownAuthType(account), OauthMicrosoft);
		}
	});

	it("comes from the row for any other provider", () => {
		const account = { authType: Oauth, provider: "example" };

		assert.equal(signInProviderOf(account), "example");
		assert.equal(shownAuthType(account), Oauth);
	});

	it("is its password when the provider is for the calendar alone", () => {
		const account = { authType: Password, provider: "example" };

		assert.equal(signInProviderOf(account), undefined);
		assert.equal(linkedProviderOf(account), "example");
		assert.equal(shownAuthType(account), Password);
	});

	it("is stored in the old form for a new Microsoft account only", () => {
		assert.deepEqual(signInFieldsFor("microsoft"), {
			authType: OauthMicrosoft,
			provider: "",
		});
		assert.deepEqual(signInFieldsFor("example"), {
			authType: Oauth,
			provider: "example",
		});
	});
});
