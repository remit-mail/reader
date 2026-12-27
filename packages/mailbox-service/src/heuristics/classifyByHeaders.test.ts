import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MessageCategory } from "@remit/domain-enums";
import type { ProviderList } from "@remit/mail-oauth-service";
import { madeUpProvider } from "@remit/mail-oauth-service/test-helpers/made-up-provider";
import { type ParsedMail, simpleParser } from "mailparser";
import {
	classifyByHeaders,
	extractAuthenticity,
	extractAuthResult,
	extractHasListUnsubscribe,
	extractProviderSpam,
} from "./classifyByHeaders.js";
import { trustedAuthservIds } from "./trustedAuthservIds.js";

const PROVIDERS: ProviderList = async () => [{ provider: madeUpProvider() }];

const buildEml = (lines: string[]): Buffer => Buffer.from(lines.join("\r\n"));

const parse = async (lines: string[]) => simpleParser(buildEml(lines));

describe("classifyByHeaders", () => {
	it("returns automated for Auto-Submitted: auto-generated", async () => {
		const parsed = await parse([
			"From: noreply@example.com",
			"To: bob@example.com",
			"Subject: Out of office",
			"Auto-Submitted: auto-generated",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.automated);
	});

	it("returns automated for Auto-Submitted: auto-replied", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: Re: vacation",
			"Auto-Submitted: auto-replied",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.automated);
	});

	it("ignores Auto-Submitted: no", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: hello",
			"Auto-Submitted: no",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.uncategorized);
	});

	it("returns automated for Precedence: bulk", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: announcement",
			"Precedence: bulk",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.automated);
	});

	it("returns automated for Precedence: list", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: list",
			"Precedence: list",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.automated);
	});

	it("returns automated for Precedence: junk", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: junk",
			"Precedence: junk",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.automated);
	});

	it("returns transactional for a calendar invite (text/calendar part)", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: Meeting invite",
			'Content-Type: multipart/mixed; boundary="bnd"',
			"",
			"--bnd",
			"Content-Type: text/plain",
			"",
			"see attached invite",
			"--bnd",
			'Content-Type: text/calendar; method=REQUEST; name="invite.ics"',
			'Content-Disposition: attachment; filename="invite.ics"',
			"",
			"BEGIN:VCALENDAR",
			"END:VCALENDAR",
			"--bnd--",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.transactional);
	});

	it("returns transactional for a sender on the transactional allow-list (github.com)", async () => {
		const parsed = await parse([
			"From: noreply@github.com",
			"To: bob@example.com",
			"Subject: Security alert",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.transactional);
	});

	it("returns transactional for a subdomain of an allow-listed transactional domain", async () => {
		const parsed = await parse([
			"From: receipts@billing.stripe.com",
			"To: bob@example.com",
			"Subject: Receipt",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.transactional);
	});

	it("returns newsletter when both List-Unsubscribe and List-Id are present", async () => {
		const parsed = await parse([
			"From: news@news.example.com",
			"To: bob@example.com",
			"Subject: Weekly digest",
			"List-Id: <weekly.news.example.com>",
			"List-Unsubscribe: <https://news.example.com/u>",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.newsletter);
	});

	it("returns marketing when only List-Unsubscribe is present (no List-Id)", async () => {
		const parsed = await parse([
			"From: deals@shop.example.com",
			"To: bob@example.com",
			"Subject: 50% off",
			"List-Unsubscribe: <https://shop.example.com/u>",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.marketing);
	});

	it("returns social for a sender on the social allow-list (linkedin.com)", async () => {
		const parsed = await parse([
			"From: notifications@linkedin.com",
			"To: bob@example.com",
			"Subject: someone viewed your profile",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.social);
	});

	it("returns social for a subdomain of an allow-listed social domain", async () => {
		const parsed = await parse([
			"From: noreply@email.x.com",
			"To: bob@example.com",
			"Subject: New follower",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.social);
	});

	it("leaves mail no header rule matches uncategorized", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: lunch?",
			"",
			"hi bob, lunch on friday?",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.uncategorized);
	});

	it("transactional rule wins over List-Unsubscribe", async () => {
		// GitHub mail typically has List-Unsubscribe + List-Id (newsletter
		// signal), but the EDD says transactional allow-list wins because
		// receipts/security alerts are higher priority than newsletter framing.
		const parsed = await parse([
			"From: noreply@github.com",
			"To: bob@example.com",
			"Subject: Security alert",
			"List-Id: <alerts.github.com>",
			"List-Unsubscribe: <https://github.com/u>",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.transactional);
	});

	it("List-Unsubscribe wins over Auto-Submitted", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: list bounce",
			"Auto-Submitted: auto-generated",
			"List-Unsubscribe: <https://example.com/u>",
			"",
			"body",
		]);
		assert.equal(classifyByHeaders(parsed), MessageCategory.marketing);
	});
});

// Every receiver name the fixtures below use, as if one provider wrote them.
const RECEIVERS = [".example", ".example.com", ".example.net"];

const signalOf = async (lines: string[], trusted = RECEIVERS) => {
	const parsed = await parse([...lines, "", "body"]);
	return extractAuthenticity(parsed, extractAuthResult(parsed, trusted));
};

const checked = (...signatures: string[]): string =>
	`Authentication-Results: mx.example.com; ${signatures.join("; ")}`;

describe("extractAuthenticity", () => {
	it("has no signal for a signature nobody checked", async () => {
		assert.equal(
			await signalOf([
				"From: alice@example.com",
				"DKIM-Signature: v=1; a=rsa-sha256; d=example.com; s=sel; b=xxx",
			]),
			null,
		);
	});

	it("has no signal without a From address", async () => {
		assert.equal(
			await signalOf(["From: ", checked("dkim=pass header.d=relay.example")]),
			null,
		);
	});

	it("has no signal for a signature that failed the check", async () => {
		assert.equal(
			await signalOf([
				"From: alice@acme.example",
				checked("dkim=fail header.d=relay.example"),
			]),
			null,
		);
	});

	for (const [label, from, signature] of [
		["the From domain", "acme.example", "header.d=acme.example"],
		["its parent", "mail.acme.example", "header.d=acme.example"],
		["its child", "acme.example", "header.d=mail.acme.example"],
		[
			"header.i only, as Gmail writes it",
			"acme.example",
			"header.i=@acme.example",
		],
	] as const) {
		it(`matches a checked signature from ${label}`, async () => {
			const signal = await signalOf([
				`From: alice@${from}`,
				checked(`dkim=pass ${signature}`),
			]);
			assert.equal(signal?.dkimMismatch, false);
		});
	}

	it("finds the matching signature wherever it stands", async () => {
		assert.deepEqual(
			await signalOf([
				"From: alice@acme.example",
				checked(
					"dkim=pass header.d=relay-a.example",
					"dkim=pass header.d=acme.example",
					"dkim=pass header.d=relay-b.example",
				),
			]),
			{
				fromDomain: "acme.example",
				dkimMismatch: false,
				signerDomain: "acme.example",
			},
		);
	});

	it("names the first other signer when none matches", async () => {
		assert.deepEqual(
			await signalOf([
				"From: alice@acme.example",
				"DKIM-Signature: v=1; a=rsa-sha256; d=acme.example; s=sel; b=xxx",
				checked(
					"dkim=fail header.d=acme.example",
					"dkim=pass header.d=relay-a.example",
					"dkim=pass header.d=relay-b.example",
				),
			]),
			{
				fromDomain: "acme.example",
				dkimMismatch: true,
				signerDomain: "relay-a.example",
			},
		);
	});

	it("believes only the other signer in a header the provider did not write", async () => {
		const own = checked("dkim=pass header.d=acme.example");
		const both = checked(
			"dkim=pass header.d=acme.example",
			"dkim=pass header.d=relay.example",
		);
		assert.equal(await signalOf(["From: alice@acme.example", own], []), null);
		const signal = await signalOf(["From: alice@acme.example", both], []);
		assert.equal(signal?.dkimMismatch, true);
		assert.equal(signal?.signerDomain, "relay.example");
	});
});

describe("which Authentication-Results count", () => {
	const EXAMPLE = "imap.example.test";
	const ICLOUD = "imap.mail.me.com";
	const MICROSOFT = "outlook.office365.com";
	const UNLISTED = "imap.example.com";

	const countedFor = async (imapHost: string, ...headers: string[]) =>
		extractAuthResult(
			await parse([
				...headers.map((header) => `Authentication-Results: ${header}`),
				"From: Alice <alice@acme.example>",
				"",
				"body",
			]),
			await trustedAuthservIds(PROVIDERS, imapHost),
		);

	const icloud = (dmarc: string): string[] => [
		'bimi.icloud.com; bimi=skipped reason="insufficient dmarc"',
		"arc.icloud.com; arc=none",
		`dmarc.icloud.com; dmarc=${dmarc} header.from=acme.example`,
		"dkim-verifier.icloud.com; dkim=pass (2048-bit key) header.d=acme.example header.i=@acme.example",
		"spf.icloud.com; spf=pass smtp.mailfrom=bounce@acme.example",
	];

	it("reads iCloud's one header per check together", async () => {
		assert.deepEqual(await countedFor(ICLOUD, ...icloud("pass")), {
			source: "Provider",
			signerDomain: "acme.example",
			envelopeDomain: "acme.example",
			dmarc: "Pass",
			spf: "Pass",
			dkim: "Pass",
			arc: "None",
		});
		assert.equal((await countedFor(ICLOUD, ...icloud("fail"))).dmarc, "Fail");
	});

	for (const [imapHost, header] of [
		["IMAP.Example.test", "mx.example.test; dmarc=pass"],
		["imap2.example.test", "mx.example.test; dmarc=pass"],
		["imap.mail.yahoo.com", "atlas101.free.mail.ne1.yahoo.com; dmarc=pass"],
		["imap.aol.com", "atlas101.aol.mail.ne1.yahoo.com; dmarc=pass"],
		["imap.fastmail.com", "phl-mx-01.messagingengine.com; dmarc=pass"],
		["imap.one.com", "mx1.pub.mailpod1-cph3.one.com; dmarc=pass"],
	] as const) {
		it(`counts a pass the provider of ${imapHost} wrote`, async () => {
			const counted = await countedFor(imapHost, header);
			assert.equal(counted.source, "Provider");
			assert.equal(counted.dmarc, "Pass");
		});
	}

	for (const [label, imapHost, header] of [
		[
			"another name",
			EXAMPLE,
			"mx.example.com; dmarc=pass; spf=pass; dkim=pass header.d=acme.example; arc=pass",
		],
		["a lookalike name", EXAMPLE, "mx.notexample.test; dmarc=pass; arc=pass"],
		[
			"a name below the provider's",
			EXAMPLE,
			"x.mx.example.test; dmarc=pass; arc=pass",
		],
		["no name", EXAMPLE, "spf=pass; dmarc=pass"],
		[
			"no name at Microsoft",
			MICROSOFT,
			"spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=acme.example; dkim=pass header.d=acme.example; dmarc=pass action=none header.from=acme.example",
		],
		[
			"Microsoft's name at Microsoft",
			MICROSOFT,
			"mx.microsoft.com 1; dmarc=pass",
		],
		[
			"a host outside the table",
			UNLISTED,
			"mx.example.com; dmarc=pass; spf=pass",
		],
		[
			"a host that only resembles a listed one",
			"imap.notexample.test",
			"mx.example.test; dmarc=pass",
		],
	] as const) {
		it(`gives no verdict for a pass under ${label}`, async () => {
			assert.deepEqual(await countedFor(imapHost, header), {
				source: "Other",
				signerDomain: undefined,
				envelopeDomain: undefined,
				dmarc: undefined,
				spf: undefined,
				dkim: undefined,
				arc: undefined,
			});
		});
	}

	it("keeps a fail under any name when the provider wrote no header", async () => {
		const results = "dmarc=fail; spf=softfail; dkim=fail";
		for (const [imapHost, header] of [
			[UNLISTED, `mx.example.com; ${results}`],
			[EXAMPLE, `mx.example.com; ${results}`],
			[MICROSOFT, results],
		] as const) {
			const counted = await countedFor(imapHost, header);
			assert.equal(counted.dmarc, "Fail");
			assert.equal(counted.spf, "Softfail");
			assert.equal(counted.dkim, "Fail");
		}
	});

	it("keeps the provider's fail whatever another name says, in either order", async () => {
		const own = "mx.example.test; dmarc=fail";
		const forged = "mx.example.com; dmarc=pass";
		assert.equal((await countedFor(EXAMPLE, own, forged)).dmarc, "Fail");
		assert.equal((await countedFor(EXAMPLE, forged, own)).dmarc, "Fail");
	});

	it("ignores another name where the provider reports no DMARC result", async () => {
		const own = "mx.example.test; spf=pass";
		for (const verdict of ["pass", "fail"]) {
			const other = `mx.example.com; dmarc=${verdict}`;
			assert.equal((await countedFor(EXAMPLE, other, own)).dmarc, undefined);
		}
	});

	it("ignores a neighbour of the name the provider wrote", async () => {
		for (const [imapHost, own, neighbour] of [
			[EXAMPLE, "mx.example.test", "x.example.test"],
			["imap.mail.yahoo.com", "atlas.mail.yahoo.com", "x.yahoo.com"],
			["imap.fastmail.com", "mx1.messagingengine.com", "x.messagingengine.com"],
			["imap.one.com", "mx.one.com", "x.one.com"],
			[ICLOUD, "spf.icloud.com", "x.icloud.com"],
		] as const) {
			const counted = await countedFor(
				imapHost,
				`${own}; spf=pass`,
				`${neighbour}; dmarc=pass; arc=pass; dkim=pass header.d=acme.example`,
			);
			assert.equal(counted.source, "Provider");
			assert.equal(counted.dmarc, undefined);
			assert.equal(counted.arc, undefined);
			assert.equal(counted.signerDomain, undefined);
		}
	});

	it("ignores a name below the provider's, above and below its own header", async () => {
		const own = "mx.example.test; spf=none; dmarc=fail";
		const forged =
			"x.mx.example.test; dmarc=pass; spf=pass; arc=pass; dkim=pass header.d=acme.example";
		const expected = await countedFor(EXAMPLE, own);
		assert.equal(expected.dmarc, "Fail");
		assert.deepEqual(await countedFor(EXAMPLE, forged, own), expected);
		assert.deepEqual(await countedFor(EXAMPLE, own, forged), expected);
	});

	it("ignores a name below the one of a check iCloud left out", async () => {
		const results =
			"dmarc=pass; spf=pass; arc=pass; dkim=pass header.d=acme.example";
		for (const own of [
			"arc.icloud.com",
			"dmarc.icloud.com",
			"dkim-verifier.icloud.com",
			"spf.icloud.com",
		]) {
			const others = icloud("pass").filter((h) => !h.startsWith(`${own};`));
			assert.deepEqual(
				await countedFor(ICLOUD, ...others, `x.${own}; ${results}`),
				await countedFor(ICLOUD, ...others),
			);
		}
	});

	it("uses the matching signature across the provider's headers", async () => {
		const counted = await countedFor(
			"imap.fastmail.com",
			"mx1.messagingengine.com; dkim=fail header.d=relay.example",
			"mx1.messagingengine.com; dkim=pass header.d=acme.example",
		);
		assert.equal(counted.dkim, "Pass");
	});

	it("keeps a DKIM fail beside a forged header that repeats the receiver's name", async () => {
		const counted = await countedFor(
			UNLISTED,
			"mx.example.com; dkim=fail header.d=relay.example; dmarc=fail",
			"mx.example.com; dkim=pass header.d=acme.example",
		);
		assert.equal(counted.dkim, "Fail");
	});
});

const assertNothingCounts = (parsed: ParsedMail): void => {
	const { source, ...counted } = extractAuthResult(parsed, RECEIVERS);
	assert.equal(source, "None");
	assert.ok(Object.values(counted).every((value) => value === undefined));
};

describe("extractAuthResult", () => {
	it("finds nothing when the Authentication-Results header is absent", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: no auth-results",
			"",
			"body",
		]);
		assertNothingCounts(parsed);
	});

	it("parses dmarc=pass spf=pass dkim=pass", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: auth results",
			"Authentication-Results: mx.example.com; dmarc=pass; spf=pass; dkim=pass",
			"",
			"body",
		]);
		const result = extractAuthResult(parsed, RECEIVERS);
		assert.equal(result.dmarc, "Pass");
		assert.equal(result.spf, "Pass");
		assert.equal(result.dkim, "Pass");
	});

	it("parses dmarc=fail", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: auth results",
			"Authentication-Results: mx.example.com; dmarc=fail",
			"",
			"body",
		]);
		const result = extractAuthResult(parsed, RECEIVERS);
		assert.equal(result.dmarc, "Fail");
	});

	it("returns undefined for mechanism when absent", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: partial",
			"Authentication-Results: mx.example.com; spf=softfail",
			"",
			"body",
		]);
		const result = extractAuthResult(parsed, RECEIVERS);
		assert.equal(result.spf, "Softfail");
		assert.equal(result.dmarc, undefined);
		assert.equal(result.dkim, undefined);
	});
});

describe("extractProviderSpam", () => {
	it("returns null when no spam headers are present", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: clean",
			"",
			"body",
		]);
		assert.equal(extractProviderSpam(parsed), null);
	});

	it("parses X-SpamExperts-Class: ham as classified=false", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: spamexperts ham",
			"X-SpamExperts-Class: ham",
			"",
			"body",
		]);
		const result = extractProviderSpam(parsed);
		assert.ok(result);
		assert.equal(result.classified, false);
		assert.equal(result.source, "x-spamexperts-class");
	});

	it("parses X-SpamExperts-Class: spam as classified=true", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: spamexperts spam",
			"X-SpamExperts-Class: spam",
			"",
			"body",
		]);
		const result = extractProviderSpam(parsed);
		assert.ok(result);
		assert.equal(result.classified, true);
		assert.equal(result.source, "x-spamexperts-class");
	});

	it("parses X-Spam-Status: Yes with score", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: spam status",
			"X-Spam-Status: Yes, score=8.4 required=5.0",
			"",
			"body",
		]);
		const result = extractProviderSpam(parsed);
		assert.ok(result);
		assert.equal(result.classified, true);
		assert.equal(result.score, "8.4");
		assert.equal(result.source, "x-spam-status");
	});

	it("parses X-Spam-Status: No as classified=false", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: not spam",
			"X-Spam-Status: No, score=1.2",
			"",
			"body",
		]);
		const result = extractProviderSpam(parsed);
		assert.ok(result);
		assert.equal(result.classified, false);
	});
});

describe("extractHasListUnsubscribe", () => {
	it("returns false when no List-Unsubscribe header", async () => {
		const parsed = await parse([
			"From: alice@example.com",
			"To: bob@example.com",
			"Subject: personal",
			"",
			"body",
		]);
		assert.equal(extractHasListUnsubscribe(parsed), false);
	});

	it("returns true when List-Unsubscribe header is present", async () => {
		const parsed = await parse([
			"From: newsletter@example.com",
			"To: bob@example.com",
			"Subject: our newsletter",
			"List-Unsubscribe: <https://example.com/unsubscribe>",
			"",
			"body",
		]);
		assert.equal(extractHasListUnsubscribe(parsed), true);
	});
});

const withBody = (lines: string[]): string[] => [...lines, "", "body"];

const verdictsOf = (parsed: ParsedMail) => {
	const { dmarc, spf, dkim } = extractAuthResult(parsed, RECEIVERS);
	return { dmarc, spf, dkim };
};

describe("Authentication-Results adversarial findings (#657)", () => {
	it("keeps the aligned dkim result when a comment carries a semicolon", async () => {
		const parsed = await parse(
			withBody([
				"From: Alice <alice@acme.example>",
				"Authentication-Results: gw.example; dkim=fail (1024-bit key; unprotected) header.d=acme.example; dkim=pass header.d=relay.example; dmarc=fail (p=REJECT) header.from=acme.example",
				"X-Spam-Status: No, score=0.1",
			]),
		);
		assert.deepEqual(verdictsOf(parsed), {
			dmarc: "Fail",
			spf: undefined,
			dkim: "Fail",
		});
		assert.equal(
			extractAuthResult(parsed, RECEIVERS).signerDomain,
			"relay.example",
		);
	});

	it("checks alignment even when an unrelated dkim=pass is present", async () => {
		const header = (extra: string) =>
			parse(
				withBody([
					"From: Alice <alice@acme.example>",
					`Authentication-Results: gw.corp.example; ${extra}dkim=fail (body hash did not verify) header.d=acme.example; dmarc=fail (p=REJECT) header.from=acme.example`,
					"X-Spam-Status: No, score=0.1",
				]),
			);
		const without = await header("");
		const withEsp = await header("dkim=pass header.d=esp-mailer.example; ");
		assert.deepEqual(verdictsOf(withEsp), verdictsOf(without));
	});

	it("compares list mail with the list's own checked signature", async () => {
		assert.deepEqual(
			await signalOf([
				"From: Alice <alice@acme.example>",
				"To: list@googlegroups.example",
				"Authentication-Results: mx.google.example; dkim=pass header.d=googlegroups.example; spf=pass smtp.mailfrom=googlegroups.example; dmarc=fail (p=REJECT) header.from=acme.example",
				"List-Id: <list.googlegroups.example>",
			]),
			{
				fromDomain: "acme.example",
				dkimMismatch: true,
				signerDomain: "googlegroups.example",
			},
		);
	});

	it("never lets a prepended header vouch for the From domain", async () => {
		assert.equal(
			await signalOf([
				"Authentication-Results: anything-i-like; dkim=pass header.d=bank.example",
				"From: Security <security@bank.example>",
				"DKIM-Signature: v=1; a=rsa-sha256; d=phish-host.example; s=sel; b=xxx",
			]),
			null,
		);
	});

	it("never lets a sender-added header hide the receiving MTA's dmarc=fail", async () => {
		const parsed = await parse(
			withBody([
				"Authentication-Results: mx.example.com; dmarc=fail",
				"Authentication-Results: whatever; dkim=pass header.d=evil-mimic.example; dmarc=pass header.from=evil-mimic.example",
				"From: Support <support@evil-mimic.example>",
				"To: me@example.com",
				"Subject: Verify your account",
				"DKIM-Signature: v=1; a=rsa-sha256; d=relay.example.net; s=sel; b=xxx",
				"X-Spam-Status: No, score=0.1",
			]),
		);
		const result = extractAuthResult(parsed, RECEIVERS);
		assert.equal(result.dmarc, "Fail");
		assert.equal(result.signerDomain, undefined);
	});

	it("never lets a sender-added aligned dkim=pass override the receiver's verdict", async () => {
		const receivers = [
			"Authentication-Results: mx.me.example; dkim=fail header.d=phish.example; dmarc=fail header.from=bank.example",
			"Authentication-Results: mx.me.example; dkim=none; dmarc=fail header.from=bank.example",
		];
		const forged = "Authentication-Results: x; dkim=pass header.d=bank.example";
		for (const [receiver, expected] of [
			[receivers[0], "Fail"],
			[receivers[1], "None"],
		] as const) {
			const parsed = await parse(
				withBody([receiver, forged, "From: B <s@bank.example>"]),
			);
			assert.equal(
				extractAuthResult(parsed, RECEIVERS).dkim,
				expected,
				receiver,
			);
		}
	});

	it("never reads dkim=fail out of another method's comment", async () => {
		const parsed = await parse(
			withBody([
				"From: Alice <alice@acme.example>",
				"Authentication-Results: mx.example.net; arc=fail (i=1 spf=fail; dkim=fail",
				"  header.d=arcsigner.example; dmarc=fail); spf=pass smtp.mailfrom=acme.example;",
				"  dmarc=pass header.from=acme.example",
			]),
		);
		assert.deepEqual(verdictsOf(parsed), {
			dmarc: "Pass",
			spf: "Pass",
			dkim: undefined,
		});
	});

	it("reads dmarc from its own resinfo, not from an arc comment", async () => {
		const parsed = await parse(
			withBody([
				"From: Alice <alice@acme.example>",
				"Authentication-Results: gw.example; arc=pass (i=1 dmarc=fail fromdomain=acme.example); dmarc=pass header.from=acme.example",
			]),
		);
		assert.equal(extractAuthResult(parsed, RECEIVERS).dmarc, "Pass");
	});

	describe("grammar edge cases", () => {
		const dkimFor = async (value: string) =>
			extractAuthResult(
				await parse(
					withBody([
						"From: Alice <alice@acme.example>",
						`Authentication-Results: ${value}`,
					]),
				),
				RECEIVERS,
			).dkim;

		it("aligns a signing domain written with a trailing root dot", async () => {
			assert.equal(
				await dkimFor(
					"gw.example; dkim=fail header.d=esp.example; dkim=pass header.d=acme.example.",
				),
				"Pass",
			);
		});

		it("never aligns a header.i without an @", async () => {
			assert.equal(
				await dkimFor(
					"gw.example; dkim=fail header.d=esp.example; dkim=pass header.i=acme.example",
				),
				"Fail",
			);
		});

		it("never aligns a result whose header.i falls outside header.d", async () => {
			assert.equal(
				await dkimFor(
					"gw.example; dkim=fail header.d=esp.example; dkim=pass header.d=acme.example header.i=@evil.example",
				),
				"Fail",
			);
		});

		it("aligns through header.i when header.d is absent", async () => {
			assert.equal(
				await dkimFor(
					"gw.example; dkim=fail header.d=esp.example; dkim=pass header.i=alice@mail.acme.example",
				),
				"Pass",
			);
		});

		it("reads upper-case tokens", async () => {
			const parsed = await parse(
				withBody([
					"From: Alice <alice@acme.example>",
					"Authentication-Results: GW.EXAMPLE; DKIM=FAIL HEADER.D=EVIL.EXAMPLE; DMARC=FAIL",
				]),
			);
			assert.deepEqual(verdictsOf(parsed), {
				dmarc: "Fail",
				spf: undefined,
				dkim: "Fail",
			});
		});

		it("reads a folded header whose continuation starts with dkim=", async () => {
			const parsed = await parse(
				withBody([
					"From: Alice <alice@acme.example>",
					"Authentication-Results: mx.example.com;",
					"\tdkim=pass header.d=acme.example;",
					"\tdmarc=fail header.from=acme.example",
				]),
			);
			assert.deepEqual(verdictsOf(parsed), {
				dmarc: "Fail",
				spf: undefined,
				dkim: "Pass",
			});
		});

		it("prefers the aligned result wherever it is listed", async () => {
			assert.equal(
				await dkimFor(
					"gw.example; dkim=fail header.d=esp-mailer.example; dkim=pass header.d=acme.example; dmarc=fail",
				),
				"Pass",
			);
		});

		it("reads dkim=fail with no domain", async () => {
			assert.equal(await dkimFor("gw.example; dkim=fail; dmarc=fail"), "Fail");
		});

		it("never reads an unrecognised result as a pass", async () => {
			assert.equal(
				await dkimFor(
					"gw.example; dkim=pass header.d=acme.example; dkim=permerror header.d=acme.example",
				),
				undefined,
			);
		});
	});

	describe("fail closed", () => {
		it("yields no result for an empty header", async () => {
			const parsed = await parse(
				withBody([
					"From: Alice <alice@acme.example>",
					"Authentication-Results:    ",
				]),
			);
			assertNothingCounts(parsed);
		});

		it("yields no result for a header that does not parse", async () => {
			const parsed = await parse(
				withBody([
					"From: Alice <alice@acme.example>",
					"Authentication-Results: mx.example; dmarc=pass (unterminated",
				]),
			);
			assertNothingCounts(parsed);
		});

		it("ignores an unparseable header below the receiver's", async () => {
			const parsed = await parse(
				withBody([
					"Authentication-Results: mx.example.com; dmarc=fail header.from=acme.example",
					"From: Alice <alice@acme.example>",
					"Authentication-Results: forged; dmarc=pass )",
				]),
			);
			assert.equal(extractAuthResult(parsed, RECEIVERS).dmarc, "Fail");
		});
	});
});
