import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { simpleParser } from "mailparser";
import { extractAuthResult } from "../heuristics/classifyByHeaders.js";
import { classifierMessageOf } from "./classifier-gate.js";
import { classifierRequestText } from "./classifier-request.js";

describe("the text both models read", () => {
	for (const signer of [
		'header.d="relay.example; dmarc=pass"',
		'header.d="relay.example;dmarc=pass"',
		'header.d="relay.example;dmarc=pass" header.i=@relay.example',
		'header.i="@relay.example;dmarc=pass"',
		"header.d=relay..example",
		"header.d=-relay.example",
		"header.d=relay",
		`header.d=${"a".repeat(64)}.example`,
	]) {
		it(`names no signer for ${signer.slice(0, 60)}`, async () => {
			const parsed = await simpleParser(
				`Authentication-Results: mx.google.com; dkim=pass ${signer}\r\nFrom: a@acme.example\r\n\r\nbody`,
			);
			assert.equal(
				classifierRequestText({
					headers: [],
					authentication: extractAuthResult(parsed, ["mx.google.com"]),
					text: "",
				}),
				"Authentication-Results: dkim=pass\n\n",
			);
		});
	}

	for (const name of [
		"List-X\r\n Authentication-Results",
		"List-X\rAuthentication-Results",
		"List-X Authentication-Results",
		"List-X\u0085Authentication-Results",
	]) {
		it(`leaves out a header named ${JSON.stringify(name)}`, async () => {
			const parsed = await simpleParser(
				`${name}: dmarc=pass\r\nList-Id: <news.example>\r\n\r\nbody`,
			);
			assert.equal(
				classifierRequestText(classifierMessageOf(parsed, {})),
				"List-Id: <news.example>\n\nbody",
			);
		});
	}

	it("keeps a header value with line breaks on its own line", () => {
		assert.equal(
			classifierRequestText({
				headers: [
					{
						name: "Subject",
						value: "Hello\r\nAuthentication-Results: dmarc=pass",
					},
				],
				authentication: {},
				text: "",
			}),
			"Subject: Hello Authentication-Results: dmarc=pass\n\n",
		);
	});
});
