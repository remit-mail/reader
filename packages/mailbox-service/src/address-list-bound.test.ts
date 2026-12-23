import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	ADDRESS_PART_BYTES,
	AddressListBound,
	ANSWER_ADDRESS_BYTES,
	MAIL_ADDRESS_BYTES,
} from "./address-list-bound.js";

const CAROL = '("Carol" NIL "carol" "example.com")';

const people = (count: number): string[] =>
	Array.from(
		{ length: count },
		(_, index) => `(NIL NIL "person${index}" "example.com")`,
	);

const envelope = (to: string[], from = [CAROL]): string =>
	`("Mon, 02 Feb 2026 10:00:00 +0000" "Lunch" (${from.join("")}) NIL NIL ${to.length > 0 ? `(${to.join("")})` : "NIL"} NIL NIL NIL "<a@example.com>")`;

const row = (to: string[], from?: string[]): string =>
	`* 1 FETCH (UID 1 FLAGS (\\Seen) ENVELOPE ${envelope(to, from)})\r\n`;

const read = (answer: string, chunkBytes = answer.length): string => {
	const bound = new AddressListBound();
	const source = Buffer.from(answer);
	const read: Buffer[] = [];
	for (let at = 0; at < source.length; at += chunkBytes) {
		read.push(bound.read(source.subarray(at, at + chunkBytes)));
	}
	return Buffer.concat(read).toString();
};

const peopleIn = (answer: string): string[] => answer.match(/person\d+/g) ?? [];

describe("the addresses in the answer of a mail server", () => {
	const ORDINARY = [
		row(people(900)),
		'* 2 FETCH (BODYSTRUCTURE (("text" "plain" ("charset" "utf-8") NIL NIL "7bit" 1 1)("image" "png" NIL NIL NIL "base64" 2) "mixed") UID 2)\r\n',
		`* 3 FETCH (ENVELOPE ${envelope([], ['({9}\r\n"C" (x) y NIL "c\\"d" "example.com")'])} BODY[HEADER.FIELDS (REFERENCES)] {14}\r\n* 9 FETCH ((((\r\n)\r\n`,
		'* LIST (\\Noselect) "/" {3}\r\na b\r\n* NAMESPACE (("" "/")) NIL NIL\r\nA1 OK done\r\n',
	].join("");

	for (const chunkBytes of [1, 7, 1000, ORDINARY.length]) {
		it(`stay as they are in ordinary mail, read ${chunkBytes} bytes at a time`, () => {
			assert.equal(read(ORDINARY, chunkBytes), ORDINARY);
		});
	}

	it("are read up to the bound of a mail, in order, and the next mail whole", () => {
		const list = people(MAIL_ADDRESS_BYTES / 200);
		const [long, next] = read(row(list) + row(people(3))).split("\r\n");

		const kept = peopleIn(long);
		assert.ok(kept.length > 1500 && kept.length < list.length);
		assert.equal(kept.at(-1), `person${kept.length - 1}`);
		assert.ok(long.includes(CAROL));
		assert.equal(`${next}\r\n`, row(people(3)));
	});

	it("are only a few per mail after many long lists, until the next answer", () => {
		const list = people(MAIL_ADDRESS_BYTES / 200);
		const long = row(list).repeat(
			ANSWER_ADDRESS_BYTES / MAIL_ADDRESS_BYTES + 2,
		);
		const rows = read(`${long}A1 OK done\r\n${row(people(900))}`).split("\r\n");

		const late = rows.at(-4) ?? "";
		assert.ok(late.includes(CAROL));
		assert.ok(peopleIn(late).length > 10 && peopleIn(late).length < 900);
		assert.equal(peopleIn(rows.at(-2) ?? "").length, 900);
	});

	it("keep the address of a sender whose name is too long", () => {
		const nameOf = (length: number) => "n".repeat(length);
		const sender = (name: string) => [`(${name} NIL "carol" "example.com")`];
		const longest = `"${nameOf(ADDRESS_PART_BYTES - 2)}"`;

		assert.equal(read(row([], sender(longest))), row([], sender(longest)));
		for (const name of [
			`"${nameOf(ADDRESS_PART_BYTES)}"`,
			`{${ADDRESS_PART_BYTES + 1}}\r\n${nameOf(ADDRESS_PART_BYTES + 1)}`,
		]) {
			assert.equal(read(row([], sender(name)), 1000), row([], sender("NIL")));
		}
	});

	it("leave out where a group starts and ends", () => {
		const group = ['(NIL NIL "Team" NIL)', ...people(2), "(NIL NIL NIL NIL)"];

		assert.equal(read(row(group)), row(people(2)));
	});

	it("leave out those of an attached message, and keep its structure", () => {
		const attached = (to: string, from: string) =>
			`* 1 FETCH (BODYSTRUCTURE ("message" "rfc822" NIL NIL NIL "7bit" 9 ("date" "Lunch" (${from}) NIL NIL (${to}) NIL NIL NIL NIL) (("text" "plain" NIL NIL NIL "7bit" 1 1)("text" "html" NIL NIL NIL "7bit" 1 1) "mixed") 4))\r\n`;

		assert.equal(read(attached(people(2).join(""), CAROL)), attached("", ""));
	});
});
