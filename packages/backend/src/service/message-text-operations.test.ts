import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { wholeText } from "./message-text-operations.js";

const part = (partPath: string, mediaSubtype: string) => ({
	partPath,
	mediaType: "TEXT",
	mediaSubtype,
	isMultipart: false,
});

const textOf = (plain: string, html: string) =>
	wholeText(
		[part("1", "plain"), part("2", "html")],
		async ([partPath]) => [partPath === "1" ? plain : html],
		1024,
	);

describe("the whole text of a message", () => {
	it("is the plain text as it was written", async () => {
		assert.deepEqual(await textOf("  indented\n", "<p>other</p>"), {
			source: "Plain",
			text: "  indented\n",
		});
	});

	it("comes from the HTML when the plain text is blank", async () => {
		assert.deepEqual(await textOf(" \r\n", "<p>Hello</p>"), {
			source: "Html",
			text: "Hello",
		});
	});

	it("is none when neither part says anything", async () => {
		assert.deepEqual(await textOf("", '<img src="cid:one">'), {
			source: "None",
			text: "",
		});
	});
});
