import assert from "node:assert/strict";
import { it } from "node:test";
import type { AddressObject } from "mailparser";
import { ADDRESS_HEADER_BYTES, addressHeaderBound } from "./address-headers.js";
import { parseMessageBody } from "./body-parse.js";

const people = (count: number): string[] =>
	Array.from({ length: count }, (_, index) => `person${index}@example.com`);

const mailTo = (recipients: string[]) =>
	parseMessageBody(
		Buffer.from(
			[
				`To: ${recipients.join(",\r\n ")}`,
				"From: Carol <carol@example.com>",
				"Subject: Lunch",
				"",
				"See you at noon.",
			].join("\r\n"),
		),
	);

const addressesOf = (to: AddressObject | AddressObject[] | undefined) =>
	[to ?? []].flat().flatMap(({ value }) => value.map(({ address }) => address));

it("reads every recipient of an ordinary long list", async () => {
	const { to } = await mailTo(people(500));

	assert.deepEqual(addressesOf(to), people(500));
});

it("reads a longer list up to the bound, and the rest of the mail as ever", async () => {
	const { to, from, subject, text } = await mailTo(people(3000));

	const read = addressesOf(to);
	assert.ok(read.length > 500 && read.length < 3000, `${read.length} read`);
	assert.deepEqual(read, people(read.length));
	assert.deepEqual(addressesOf(from), ["carol@example.com"]);
	assert.equal(subject, "Lunch");
	assert.equal(text, "See you at noon.");
});

it("keeps one bound for all parts of a mail", () => {
	const withinBound = addressHeaderBound();
	const line = `Cc: ${people(1000).join(", ")}`;
	const parts = Array.from({ length: 5 }, () =>
		withinBound([
			{ key: "cc", line },
			{ key: "subject", line: "Subject: Lunch" },
		]),
	);

	const read = parts.flat().filter(({ key }) => key === "cc");
	const bytes = read.reduce((sum, header) => sum + header.line.length, 0);
	assert.ok(bytes > 0 && bytes <= ADDRESS_HEADER_BYTES, `${bytes} read`);
	assert.equal(parts.flat().length - read.length, 5);
});
