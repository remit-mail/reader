import assert from "node:assert/strict";
import { it } from "node:test";
import { parseCounted } from "./counted-parser.js";

const taken = (html: string): number => {
	let bytes = 0;
	parseCounted(html, (more) => {
		bytes += more;
	});
	return bytes;
};

it("counts the elements, words and attributes the parser makes", () => {
	const plain = taken("<p>Thursday,at,12:30</p>");
	assert.ok(taken("<p>Thursday at 12:30</p>") > plain);
	assert.ok(taken("<p dir=ltr>Thursday,at,12:30</p>") > plain + 100);
	assert.ok(taken("<p>Thursday,<b>at</b>,12:30</p>") > plain + 300);
});

it("counts a run of spaces, or a style with spaces, as one", () => {
	const spaces = " ".repeat(40);
	assert.equal(
		taken(`<p>a</p>${spaces}<p>b</p>`) - taken("<p>a</p> <p>b</p>"),
		2 * (spaces.length - 1),
	);
	assert.equal(
		taken('<p style="color: red; margin: 0">a</p>'),
		taken('<p style="color:_red;_margin:_0">a</p>'),
	);
});
