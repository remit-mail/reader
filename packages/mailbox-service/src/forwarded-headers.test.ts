import assert from "node:assert/strict";
import { it } from "node:test";
import { forwardedHeaders } from "./forwarded-headers.js";

const people = (count: number): string =>
	Array.from(
		{ length: count },
		(_, index) => `person${index}@example.com`,
	).join(",\r\n ");

const forwarded = (...headers: string[]): Buffer =>
	Buffer.from([...headers, "", "Subject: not a header"].join("\r\n"));

const REST = [
	"From: =?utf-8?Q?Ren=C3=A9?= <rene@example.com>",
	"Subject: Lunch",
	"\ton Friday",
	"Date: Mon, 02 Feb 2026 10:00:00 +0000",
];

const READ = {
	from: '"René" <rene@example.com>',
	subject: "Lunch on Friday",
	date: "2026-02-02T10:00:00.000Z",
};

it("gives every header, also with a long list of recipients", async () => {
	const { to, cc, ...rest } = await forwardedHeaders(
		forwarded(`To: ${people(500)}`, ...REST, "Cc: dana@example.com"),
	);

	assert.equal(to?.split(", ").length, 500);
	assert.equal(cc, "dana@example.com");
	assert.deepEqual(rest, { ...READ, leftOut: [] });
});

it("leaves out only the header that is too long, and says so", async () => {
	assert.deepEqual(
		await forwardedHeaders(
			forwarded(`To: ${people(3000)}`, ...REST, "Cc: dana@example.com"),
		),
		{ ...READ, to: undefined, cc: "dana@example.com", leftOut: ["to"] },
	);
});

it("reads the headers of a message whose lines end in a line feed", async () => {
	const { subject, from } = await forwardedHeaders(
		Buffer.from("Subject: Lunch\nfrom : rene@example.com\n\nTo: nobody"),
	);

	assert.equal(subject, "Lunch");
	assert.equal(from, "rene@example.com");
});
