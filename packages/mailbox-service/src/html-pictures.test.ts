import assert from "node:assert/strict";
import { it } from "node:test";
import { withoutPictures } from "./html-pictures.js";

const PICTURE = "iVBORw0KGgo/+AAA==";
const html = (picture: string) =>
	[
		"<p>€ 4</p>",
		`<!--[if vml]><v:fill src="data:image/png;base64,${picture}"/><![endif]-->`,
		`<img src=data:image/svg+xml;name=a;BASE64,${picture}>`,
		`<td style="background:url(&quot;data:image/png;base64,${picture}&quot;)">`,
		`<td style="background:url(&#39;data:image/png;base64,${picture}&#39;)">`,
		'<a href="https://example.com/?a=1;base64,abc&src=data:image/png;base64,abc">',
		'<a href="data:application/pdf;base64,JVBERi0=">',
	].join("");

const filtered = async (content: Buffer, pieceBytes: number) => {
	const pieces = (async function* () {
		for (let at = 0; at < content.length; at += pieceBytes) {
			yield content.subarray(at, at + pieceBytes);
		}
	})();
	const kept: Buffer[] = [];
	for await (const piece of withoutPictures(pieces)) kept.push(piece);
	return Buffer.concat(kept).toString();
};

it("leaves the pictures out of HTML wherever it is cut, and nothing else", async () => {
	const stored = Buffer.from(html(PICTURE));
	for (let pieceBytes = 1; pieceBytes <= stored.length; pieceBytes += 1) {
		assert.equal(await filtered(stored, pieceBytes), html(""));
	}
});
