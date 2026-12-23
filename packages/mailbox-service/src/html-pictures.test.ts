import assert from "node:assert/strict";
import { it } from "node:test";
import { withoutPictures } from "./html-pictures.js";

const PICTURE = "iVBORw0KGgo/+AAA==";
const html = (picture: string) =>
	`<p>€ 4</p><!--[if vml]><v:fill src="data:image/png;base64,${picture}"/><![endif]--><img src=data:image/png;BASE64,${picture}><td style="background:url(data:;base64,${picture})">base64,abc`;

const filtered = async (content: Buffer, pieceBytes: number) => {
	const pieces = (async function* () {
		for (let at = 0; at < content.length; at += pieceBytes) {
			yield content.subarray(at, at + pieceBytes);
		}
	})();
	const kept: Buffer[] = [];
	let leftOut = 0;
	for await (const piece of withoutPictures(pieces, (characters) => {
		leftOut = characters;
	})) {
		kept.push(piece);
	}
	return { text: Buffer.concat(kept).toString(), leftOut };
};

it("leaves the pictures out of HTML wherever it is cut, and nothing else", async () => {
	const stored = Buffer.from(html(PICTURE));
	for (let pieceBytes = 1; pieceBytes <= stored.length; pieceBytes += 1) {
		assert.deepEqual(await filtered(stored, pieceBytes), {
			text: html(""),
			leftOut: 3 * PICTURE.length,
		});
	}
});
