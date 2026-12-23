import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	byPartPath,
	encapsulatedParts,
	inlineTextFiles,
	isEncapsulatedMessage,
	outermostMessages,
	ownParts,
	renderablePart,
} from "./message-parts.js";

const part = (partPath: string, mediaType: string, mediaSubtype: string) => ({
	partPath,
	mediaType,
	mediaSubtype,
});

const FORWARD_IN_FORWARD = [
	part("0", "MULTIPART", "mixed"),
	part("1", "TEXT", "plain"),
	part("2", "MESSAGE", "rfc822"),
	part("2.0", "MULTIPART", "mixed"),
	part("2.1", "TEXT", "plain"),
	part("2.2", "MESSAGE", "rfc822"),
	part("2.2.0", "TEXT", "plain"),
	part("3", "APPLICATION", "pdf"),
];

const paths = (parts: readonly { partPath: string }[]): string[] =>
	parts.map((p) => p.partPath);

describe("which message a part belongs to", () => {
	it("knows a forwarded message whatever the case of its type", () => {
		assert.equal(isEncapsulatedMessage(part("2", "MESSAGE", "rfc822")), true);
		assert.equal(isEncapsulatedMessage(part("2", "message", "RFC822")), true);
		assert.equal(isEncapsulatedMessage(part("2", "Message", "Global")), true);
	});

	it("does not take a delivery report for a forwarded message", () => {
		assert.equal(
			isEncapsulatedMessage(part("2", "MESSAGE", "delivery-status")),
			false,
		);
	});

	it("keeps a message's own parts and drops the forwarded message's", () => {
		assert.deepEqual(paths(ownParts(FORWARD_IN_FORWARD)), ["0", "1", "2", "3"]);
	});

	it("gives the forwarded message its parts, nested forwards included", () => {
		assert.deepEqual(paths(encapsulatedParts(FORWARD_IN_FORWARD, "2")), [
			"2.0",
			"2.1",
			"2.2",
			"2.2.0",
		]);
		assert.deepEqual(
			paths(ownParts(encapsulatedParts(FORWARD_IN_FORWARD, "2"))),
			["2.0", "2.1", "2.2"],
		);
	});

	it("names only the forwarded messages the message itself carries", () => {
		assert.deepEqual(paths(outermostMessages(FORWARD_IN_FORWARD)), ["2"]);
	});

	it("does not mistake part 20 for a part of message 2", () => {
		assert.deepEqual(
			paths(
				ownParts([part("2", "MESSAGE", "rfc822"), part("20", "TEXT", "plain")]),
			),
			["2", "20"],
		);
	});
});

describe("the order of the parts", () => {
	it("is the order of the mail, past nine parts and into a forwarded message", () => {
		const inMail = ["0", "1", "2", "2.0", "2.1", "2.2", "2.10", "3", "10"];
		assert.deepEqual(
			paths(
				[...inMail]
					.sort()
					.map((partPath) => part(partPath, "TEXT", "plain"))
					.sort(byPartPath),
			),
			inMail,
		);
	});
});

describe("the text files a message does not call attachments", () => {
	const named = (partPath: string, disposition?: string) => ({
		...part(partPath, "TEXT", "html"),
		disposition,
		dispositionFilename: "page.html",
	});
	const files = (
		...parts: (ReturnType<typeof part> & {
			isMultipart?: boolean;
			disposition?: string;
			dispositionFilename?: string;
			contentId?: string;
			startContentId?: string;
		})[]
	) => paths(inlineTextFiles(parts.map((p) => ({ isMultipart: false, ...p }))));

	it("are the named ones beside the text", () => {
		assert.deepEqual(
			files(
				named("1", "inline"),
				part("2", "TEXT", "plain"),
				named("3", "inline"),
				named("4"),
			),
			["1", "3", "4"],
		);
	});

	it("leave out a named text when nothing else is the text", () => {
		assert.deepEqual(files(named("1", "inline")), []);
		assert.deepEqual(files(named("1", "inline"), named("2", "inline")), ["2"]);
	});

	it("leave out a text that only has a name and comes before a footer", () => {
		assert.deepEqual(files(named("1"), part("2", "TEXT", "plain")), []);
	});

	it("leave out the root of a related, and only that", () => {
		const related = (startContentId?: string) => [
			{ ...part("0", "MULTIPART", "alternative"), isMultipart: true },
			part("1", "TEXT", "plain"),
			{
				...part("2", "MULTIPART", "related"),
				isMultipart: true,
				startContentId,
			},
			{ ...named("2.1", "inline"), contentId: "first@example.com" },
			{ ...named("2.2", "inline"), contentId: "second@example.com" },
		];
		assert.deepEqual(files(...related()), ["2.2"]);
		assert.deepEqual(files(...related("second@example.com")), ["2.1"]);
		assert.deepEqual(files(...related("absent@example.com")), ["2.2"]);
	});

	it("are found before the text in a mixed branch of an alternative", () => {
		assert.deepEqual(
			files(
				{ ...part("0", "MULTIPART", "alternative"), isMultipart: true },
				part("1", "TEXT", "plain"),
				{ ...part("2", "MULTIPART", "mixed"), isMultipart: true },
				named("2.1", "inline"),
				part("2.2", "TEXT", "html"),
			),
			["2.1"],
		);
	});

	it("leave out a named alternative of the text", () => {
		assert.deepEqual(
			files(
				{ ...part("1", "MULTIPART", "alternative"), isMultipart: true },
				part("1.1", "TEXT", "plain"),
				named("1.2", "inline"),
				part("2", "MESSAGE", "rfc822"),
				named("2.1", "inline"),
			),
			[],
		);
	});
});

describe("the part shown as the text of a message", () => {
	const shown = (
		...parts: (ReturnType<typeof part> & {
			isMultipart?: boolean;
			disposition?: string;
			sizeOctets?: number;
		})[]
	) =>
		renderablePart(parts.map((p) => ({ isMultipart: false, ...p })))?.partPath;

	it("is the first HTML part, whatever the case of its subtype", () => {
		assert.equal(
			shown(
				part("1", "TEXT", "plain"),
				part("2", "TEXT", "Html"),
				part("3", "TEXT", "html"),
			),
			"2",
		);
	});

	it("is the first plain text part when there is no HTML", () => {
		assert.equal(
			shown(
				{ ...part("0", "MULTIPART", "mixed"), isMultipart: true },
				part("1", "TEXT", "calendar"),
				part("2", "TEXT", "plain"),
				part("3", "TEXT", "plain"),
			),
			"2",
		);
	});

	it("is never an attachment or a part of a forwarded message", () => {
		assert.equal(
			shown(
				{ ...part("1", "TEXT", "html"), disposition: "attachment" },
				part("2", "MESSAGE", "rfc822"),
				part("2.1", "TEXT", "html"),
				part("3", "TEXT", "plain"),
			),
			"3",
		);
	});

	it("is an empty part only when every text is empty", () => {
		const empty = { ...part("1", "TEXT", "html"), sizeOctets: 0 };
		assert.equal(shown(empty, part("2", "TEXT", "plain")), "2");
		assert.equal(shown(empty), "1");
	});

	it("is absent when no part carries text", () => {
		assert.equal(shown(part("0", "APPLICATION", "pdf")), undefined);
	});
});
