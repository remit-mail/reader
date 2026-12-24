import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AccountService } from "@remit/domain-enums";
import {
	MICROSOFT_SERVICE_SCOPES,
	microsoftScopes,
	microsoftServicesGranted,
	normalizeMicrosoftScopes,
} from "./scopes.js";

const IMAP = "https://outlook.office.com/IMAP.AccessAsUser.All";
const SMTP = "https://outlook.office.com/SMTP.Send";
const CALENDAR = "https://graph.microsoft.com/Calendars.Read";
const SESSION = ["offline_access", "openid", "email"];

describe("the Microsoft scopes a service selection asks for", () => {
	test("mail asks for IMAP and SMTP and never the calendar", () => {
		assert.deepEqual(microsoftScopes([AccountService.Mail]), [
			IMAP,
			SMTP,
			...SESSION,
		]);
	});

	test("calendar asks for the Graph calendar scope and no mailbox access", () => {
		assert.deepEqual(microsoftScopes([AccountService.Calendar]), [
			CALENDAR,
			...SESSION,
		]);
	});

	test("both put mail first whatever order they arrive in", () => {
		assert.deepEqual(
			microsoftScopes([
				AccountService.Calendar,
				AccountService.Mail,
				AccountService.Calendar,
			]),
			[IMAP, SMTP, CALENDAR, ...SESSION],
		);
	});
});

describe("the scopes Microsoft reports as granted", () => {
	test("bare Graph names become full scope URIs and identity scopes drop out", () => {
		assert.deepEqual(
			normalizeMicrosoftScopes(
				"Calendars.Read openid profile email offline_access",
			),
			[CALENDAR],
		);
	});

	test("Outlook scopes keep their resource", () => {
		assert.deepEqual(normalizeMicrosoftScopes(`${IMAP} ${SMTP}`), [IMAP, SMTP]);
	});

	test("an absent scope field grants nothing", () => {
		assert.deepEqual(normalizeMicrosoftScopes(undefined), []);
	});

	test("a service counts as granted only when every one of its scopes is", () => {
		assert.deepEqual(microsoftServicesGranted([IMAP]), []);
		assert.deepEqual(microsoftServicesGranted([IMAP, SMTP]), [
			AccountService.Mail,
		]);
		assert.deepEqual(
			microsoftServicesGranted([
				CALENDAR.toLowerCase(),
				...MICROSOFT_SERVICE_SCOPES[AccountService.Mail],
			]),
			[AccountService.Mail, AccountService.Calendar],
		);
	});
});
