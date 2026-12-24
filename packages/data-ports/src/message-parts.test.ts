import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	encapsulatedParts,
	forwardedParts,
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

describe("the part shown as the text of a message", () => {
	const shown = (
		...parts: (ReturnType<typeof part> & {
			isMultipart?: boolean;
			disposition?: string;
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

	it("is absent when no part carries text", () => {
		assert.equal(shown(part("0", "APPLICATION", "pdf")), undefined);
	});
});

describe("what a forward takes along as files", () => {
	it("is every part but the text of the message, whose words the quote has", () => {
		const parts = [
			{ ...part("0", "MULTIPART", "mixed"), isMultipart: true },
			part("1", "TEXT", "plain"),
			part("2", "TEXT", "html"),
			{ ...part("3", "TEXT", "plain"), dispositionFilename: "inline.txt" },
			{ ...part("4", "TEXT", "plain"), disposition: "attachment" },
			part("5", "TEXT", "calendar"),
			{ ...part("6", "TEXT", "calendar"), dispositionFilename: "invite.ics" },
			part("7", "IMAGE", "png"),
			part("8", "MESSAGE", "delivery-status"),
			part("9", "MESSAGE", "rfc822"),
			part("9.0", "IMAGE", "png"),
			{ ...part("10", "APPLICATION", "pdf"), disposition: "inline" },
		].map((p) => ({ isMultipart: false, ...p }));

		assert.deepEqual(paths(forwardedParts(parts)), ["4", "6", "7", "9", "10"]);
	});
});
