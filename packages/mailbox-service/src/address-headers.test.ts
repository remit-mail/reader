import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AddressObject } from "mailparser";
import { ADDRESS_HEADER_BYTES, addressHeaderBound } from "./address-headers.js";
import { parseMessageBody } from "./body-parse.js";

const people = (count: number): string[] =>
	Array.from({ length: count }, (_, index) => `person${index}@example.com`);

const mailWith = (...headers: string[]) =>
	parseMessageBody(
		Buffer.from([...headers, "Subject: Lunch", "", "See you."].join("\r\n")),
		Number.POSITIVE_INFINITY,
	);

const addressesOf = (header: AddressObject | AddressObject[] | undefined) =>
	[header ?? []]
		.flat()
		.flatMap(({ value }) => value.map(({ address }) => address));

const LONG_LIST = people(3000).join(",\r\n ");
const CAROL = "From: Carol <carol@example.com>";

describe("the recipients of a mail", () => {
	it("are read whole when there are a few hundred", async () => {
		const { to } = await mailWith(`To: ${people(500).join(",\r\n ")}`, CAROL);

		assert.deepEqual(addressesOf(to), people(500));
	});

	it("are left out whole when they don't fit, and the rest is read as ever", async () => {
		const { to, cc, from, subject, text } = await mailWith(
			`To: ${LONG_LIST}`,
			CAROL,
			"Cc: dana@example.com",
		);

		assert.equal(to, undefined);
		assert.deepEqual(addressesOf(cc), ["dana@example.com"]);
		assert.deepEqual(addressesOf(from), ["carol@example.com"]);
		assert.equal(subject, "Lunch");
		assert.equal(text, "See you.");
	});

	it("are left out whole when only the first of two headers fits", async () => {
		const { to } = await mailWith(
			"To: dana@example.com",
			CAROL,
			`To: ${LONG_LIST}`,
		);

		assert.equal(to, undefined);
	});
});

describe("the sender of a mail", () => {
	const LONG = "Support and more ".repeat(2500);

	for (const [what, from] of [
		["a long quoted name", `"${LONG}" <carol@example.com>`],
		["a comma in a long quoted name", `"Support, ${LONG}" <carol@example.com>`],
		[
			"commas in a long name",
			`${"Support, ".repeat(4000)}Inc <carol@example.com>`,
		],
		[
			"entries without an address before it",
			`${"Support: ; ".repeat(4000)}Carol <carol@example.com>`,
		],
		["a long comment before the @", `<carol(${LONG})@example.com>`],
		["a long comment after the @", `<carol@(${LONG})example.com>`],
		["a long comment", `(${LONG}) carol@example.com`],
		[
			"another address in the name",
			`"a@b.example ${LONG}" <carol@example.com>`,
		],
		[
			"a long name behind it",
			`<carol@example.com> "${"Support, ".repeat(4000)}`,
		],
		["an escaped @ in quotes", `"carol\\@example.com" (${LONG})`],
		["a long list after it", `Carol <carol@example.com>, ${LONG_LIST}`],
	] as const) {
		it(`keeps its address with ${what}`, async () => {
			const { from: read } = await mailWith(`From: ${from}`);

			assert.equal(read?.value[0]?.address, "carol@example.com");
		});
	}

	it("keeps the start of a long name", async () => {
		const { from } = await mailWith(`From: "${LONG}" <carol@example.com>`);

		assert.match(from?.value[0]?.name ?? "", /^Support and more /);
	});

	it("is left out when it is long and holds no address", async () => {
		const { from } = await mailWith(`From: ${"Support, ".repeat(4000)}`);

		assert.equal(from, undefined);
	});

	it("is the first one of several", async () => {
		const { from } = await mailWith(CAROL, `From: ${LONG_LIST}`);

		assert.deepEqual(addressesOf(from), ["carol@example.com"]);
	});
});

it("leaves few separators in a long sender", () => {
	const [from] = addressHeaderBound()([
		{ key: "from", line: `From: <carol@example.com> "${LONG_LIST}` },
	]);

	assert.match(from?.line ?? "", /<carol@example\.com>/);
	assert.ok((from?.line.match(/[,;:]/g)?.length ?? 0) < 700);
});

it("keeps one bound for all parts of a mail", () => {
	const withinBound = addressHeaderBound();
	const parts = Array.from({ length: 5 }, () =>
		withinBound([
			{ key: "cc", line: `Cc: ${people(1000).join(", ")}` },
			{ key: "subject", line: "Subject: Lunch" },
		]),
	).flat();

	const read = parts.filter(({ key }) => key === "cc");
	const bytes = read.reduce((sum, { line }) => sum + line.length, 0);
	assert.ok(bytes > 0 && bytes <= ADDRESS_HEADER_BYTES, `${bytes} read`);
	assert.equal(parts.length - read.length, 5);
});
