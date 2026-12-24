/**
 * Property test for the total body-part mapper (issue #395 PR C).
 *
 * Generates 10,000 random MIME trees (depth ≤ 4, mixed/alternative/related
 * multiparts, five leaf content types, optional filenames/contentIds,
 * occasional empty leaves), renders each to an `.eml`, walks the synthetic tree
 * into `MapperInput[]`, and splits the mail with `storeMessageParts`.
 *
 * Per-iteration assertions:
 *   1. No-throw        — splitting never escapes, and stores no part twice.
 *   2. PartPath cover  — every leaf is stored, and nothing else.
 *   3. Own content     — every attachment has the bytes its own leaf was given.
 *
 * Reproducibility: seed via `MAPPER_PROPERTY_SEED` env var. Defaults to
 * `0xC0DEC0DE` so CI runs are deterministic. The generator's per-iteration
 * RNG is derived from `(baseSeed ^ iterationIndex)` so a failure on
 * iteration `N` can be reproduced as a single-iteration run with the same
 * combined seed.
 *
 * Targeted property blocks below cover PR B reviewer's three gaps:
 *   - Case-insensitive `dispositionFilename` matching.
 *   - Negative routing: `application/octet-stream` without a filename
 *     doesn't swallow a text/html attachment.
 *   - Inline `cid:` casing + angle-bracket insensitivity.
 */

import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { describe, it } from "node:test";
import { inspect } from "node:util";
import type { MapperInput } from "./body-part-mapper.js";
import {
	createRng,
	generateMimeTree,
	type MultipartNode,
	renderEml,
	treeToBodyParts,
} from "./test-helpers/mime-tree-generator.js";
import { partsOf } from "./test-helpers/part-store.js";

const DEFAULT_SEED = 0xc0dec0de;
const ITERATIONS = 10_000;

const parseSeed = (): number => {
	const raw = process.env.MAPPER_PROPERTY_SEED;
	if (!raw) return DEFAULT_SEED;
	const n = Number.parseInt(raw, 10);
	if (Number.isNaN(n)) {
		throw new Error(
			`MAPPER_PROPERTY_SEED is not a valid integer: ${JSON.stringify(raw)}`,
		);
	}
	return n | 0;
};

const collectLeafPaths = (parts: readonly MapperInput[]): string[] =>
	parts.filter((p) => !p.isMultipart).map((p) => p.partPath);

describe("body-part-mapper property: random MIME trees", () => {
	it(`pairs every leaf for ${ITERATIONS} random trees (seed-reproducible)`, async () => {
		const baseSeed = parseSeed();

		for (let i = 0; i < ITERATIONS; i++) {
			const iterSeed = (baseSeed ^ i) | 0;
			const rng = createRng(iterSeed);
			const tree = generateMimeTree(rng);
			const eml = renderEml(tree, { seed: iterSeed });
			const bodyParts = treeToBodyParts(tree);
			const leafPaths = collectLeafPaths(bodyParts);

			const parts = await partsOf(bodyParts, Buffer.from(eml)).catch(
				(error: unknown) =>
					assert.fail(
						`splitting threw for seed=${iterSeed} (iteration ${i}): ${inspect(error)}`,
					),
			);

			assert.deepEqual(
				[...parts.keys()],
				leafPaths,
				`not every leaf is stored for seed=${iterSeed} (iteration ${i})`,
			);

			// An attachment has its own leaf's bytes, never another's.
			for (const leaf of bodyParts) {
				if (leaf.disposition !== "attachment" || leaf.sizeOctets === 0)
					continue;
				const contentType = `${leaf.mediaType}/${leaf.mediaSubtype}`;
				assert.equal(
					parts.get(leaf.partPath)?.toString("utf8"),
					`leaf-${leaf.partPath}-${contentType.toLowerCase()}`,
					`wrong content for seed=${iterSeed} (iteration ${i})`,
				);
			}
		}
	});
});

/* -------------------------------------------------------------------- */
/* Targeted properties: PR B reviewer's three gaps                      */
/* -------------------------------------------------------------------- */

const TARGETED_ITERATIONS = 100;

/**
 * Random-case filename matching. Generates a tree with one html leaf and
 * one PDF attachment whose filename has a random mix of upper/lower-case
 * letters. The BODYSTRUCTURE row records the filename verbatim; mailparser
 * preserves the same string on the attachment. The dispositionFilename
 * fallback must match case-insensitively (PR B's `findByFilename` lowercases
 * both sides). With `partId === partPath` doing structural pairing first
 * this looks easy — but if mailparser ever drifts on partId we want the
 * filename fallback to keep working.
 */
describe("body-part-mapper property: case-insensitive filename match", () => {
	it("pairs a PDF leaf when the filename has random-case extension", async () => {
		const baseSeed = parseSeed() ^ 0xa1a1a1a1;

		for (let i = 0; i < TARGETED_ITERATIONS; i++) {
			const rng = createRng((baseSeed ^ i) | 0);
			const randomCase = (s: string): string =>
				[...s]
					.map((c) => (rng.bool(0.5) ? c.toUpperCase() : c.toLowerCase()))
					.join("");
			const filename = randomCase("invoice.pdf");

			const tree: MultipartNode = {
				kind: "multipart",
				subtype: "mixed",
				children: [
					{
						kind: "leaf",
						contentType: "text/html",
						bytes: Buffer.from("<p>see attached</p>", "utf8"),
					},
					{
						kind: "leaf",
						// BODYSTRUCTURE will declare octet-stream; mailparser sniffs PDF
						// from the filename. Filename-case insensitivity is the
						// load-bearing step.
						contentType: "application/octet-stream",
						bytes: Buffer.from("%PDF-fake-bytes", "utf8"),
						filename,
						disposition: "attachment",
					},
				],
			};

			const seed = (baseSeed ^ i) | 0;
			const eml = renderEml(tree, { seed });
			const bodyParts = treeToBodyParts(tree);
			const parts = await partsOf(bodyParts, Buffer.from(eml));

			assert.equal(parts.size, 2, `seed=${seed}: expected 2 parts`);
			const pdfPart = parts.get("2");
			assert.ok(pdfPart, `seed=${seed}: missing partPath=2 pair`);
			// PDF bytes (from mailparser's attachment) — must equal the rendered
			// leaf body, not an empty buffer and not the html bytes.
			assert.equal(
				pdfPart.toString("utf8"),
				"%PDF-fake-bytes",
				`seed=${seed}: PDF pair bytes mismatch (filename=${filename})`,
			);
		}
	});
});

/**
 * Negative routing: an `application/octet-stream` leaf with no filename
 * must not consume a `text/html` attachment from mailparser. With PR B's
 * mapper, the html leaf is routed via `parsed.html` (text-routing slot)
 * before the octet-stream leaf reaches the non-text pairing pipeline,
 * so the html bytes stay with their proper leaf.
 *
 * Shape: multipart/mixed with [html-leaf, octet-stream-leaf]. The
 * octet-stream has no filename, no contentId — only the positional
 * fallback can pair it. We assert that the octet-stream pair does NOT
 * receive the html body's bytes.
 */
describe("body-part-mapper property: negative routing for octet-stream", () => {
	it("does not pair an unnamed octet-stream leaf with html bytes", async () => {
		const baseSeed = parseSeed() ^ 0xb2b2b2b2;

		for (let i = 0; i < TARGETED_ITERATIONS; i++) {
			const seed = (baseSeed ^ i) | 0;
			const rng = createRng(seed);

			const htmlBody = `<html><body><p>seed-${seed}-${randomTag(rng)}</p></body></html>`;
			const octetBody = `octet-${seed}-${randomTag(rng)}`;

			const tree: MultipartNode = {
				kind: "multipart",
				subtype: "mixed",
				children: [
					{
						kind: "leaf",
						contentType: "text/html",
						bytes: Buffer.from(htmlBody, "utf8"),
					},
					{
						kind: "leaf",
						contentType: "application/octet-stream",
						bytes: Buffer.from(octetBody, "utf8"),
						// no filename, no contentId, no disposition
					},
				],
			};

			const eml = renderEml(tree, { seed });
			const bodyParts = treeToBodyParts(tree);
			const parts = await partsOf(bodyParts, Buffer.from(eml));

			assert.equal(parts.size, 2, `seed=${seed}: expected 2 parts`);

			const htmlPart = parts.get("1");
			const octetPart = parts.get("2");
			assert.ok(htmlPart, `seed=${seed}: missing html pair`);
			assert.ok(octetPart, `seed=${seed}: missing octet pair`);

			// html leaf gets the html body (text-routing slot).
			const htmlStr = htmlPart.toString("utf8");
			assert.ok(
				htmlStr.includes(`seed-${seed}-`),
				`seed=${seed}: html pair lost its body (got "${htmlStr.slice(0, 80)}")`,
			);

			// octet leaf must NOT contain the html body's marker.
			const octetStr = octetPart.toString("utf8");
			assert.ok(
				!octetStr.includes("<html>"),
				`seed=${seed}: octet pair swallowed html bytes (got "${octetStr.slice(0, 80)}")`,
			);
		}
	});
});

/**
 * Inline `cid:` casing + angle-bracket insensitivity. PR B's
 * `findByContentId` strips angle brackets and lowercases both sides, so a
 * BODYSTRUCTURE row with `contentId: "Logo@Example.ORG"` should still pair
 * with a mailparser attachment whose `cid` is `<logo@example.org>` (or any
 * mixed-case variant with/without brackets). We assert the image leaf
 * receives the image bytes — not the html ones — across random
 * permutations.
 */
describe("body-part-mapper property: cid casing + angle-bracket insensitivity", () => {
	it("pairs inline image with mixed-case bracketed contentId", async () => {
		const baseSeed = parseSeed() ^ 0xc3c3c3c3;

		for (let i = 0; i < TARGETED_ITERATIONS; i++) {
			const seed = (baseSeed ^ i) | 0;
			const rng = createRng(seed);

			const localPart = `hero-${randomTag(rng)}`;
			const domain = "example.org";
			const baseCid = `${localPart}@${domain}`;

			// Random-case for the BodyPart row's contentId. Sometimes wrapped in
			// `< >`, sometimes not. The leaf's actual Content-ID header (rendered
			// into the EML) is always lower-case with angles — that's what
			// mailparser sees.
			const rowCid = (() => {
				const cased = [...baseCid]
					.map((c) => (rng.bool(0.4) ? c.toUpperCase() : c.toLowerCase()))
					.join("");
				return rng.bool(0.5) ? `<${cased}>` : cased;
			})();

			const imageBytes = Buffer.from(`png-${seed}-${randomTag(rng)}`, "utf8");

			const tree: MultipartNode = {
				kind: "multipart",
				subtype: "related",
				children: [
					{
						kind: "leaf",
						contentType: "text/html",
						bytes: Buffer.from(`<img src="cid:${baseCid}">`, "utf8"),
					},
					{
						kind: "leaf",
						contentType: "image/png",
						bytes: imageBytes,
						contentId: baseCid, // leaf header always normalised; mailparser sees this
						disposition: "inline",
					},
				],
			};

			const eml = renderEml(tree, { seed });
			// Swap the row's contentId for the random-cased / bracketed variant —
			// simulating what BODYSTRUCTURE might persist after a sloppy sender.
			// MapperInput rows are typed as readonly via `Pick<BodyPartItem,...>`
			// so we rebuild the row rather than mutating in place.
			const bodyParts = treeToBodyParts(tree).map((row) =>
				row.mediaType === "IMAGE" ? { ...row, contentId: rowCid } : row,
			);
			const imageRow = bodyParts.find((p) => p.mediaType === "IMAGE");
			assert.ok(imageRow, `seed=${seed}: missing image row in body parts`);

			const parts = await partsOf(bodyParts, Buffer.from(eml));

			assert.equal(parts.size, 2, `seed=${seed}: expected 2 parts`);

			const imagePart = parts.get("2");
			assert.ok(imagePart, `seed=${seed}: missing image pair`);
			assert.equal(
				imagePart.toString("utf8"),
				imageBytes.toString("utf8"),
				`seed=${seed}: image pair did not receive image bytes (rowCid=${rowCid})`,
			);
		}
	});
});

describe("body-part-mapper logging", () => {
	it("says which leaf was guessed or stays empty by its path, not by a file's name", async () => {
		const row = (partPath: string, filename: string): MapperInput => ({
			partPath,
			mediaType: "TEXT",
			mediaSubtype: "CSV",
			isMultipart: false,
			disposition: "attachment",
			dispositionFilename: filename,
			contentId: `<${filename}@example.com>`,
		});
		const mail = [
			"MIME-Version: 1.0",
			'Content-Type: application/pdf; name="plan.pdf"',
			'Content-Disposition: attachment; filename="plan.pdf"',
			"",
			"%PDF-1.4",
		].join("\r\n");
		const lines: Record<string, unknown>[] = [];
		const log = (fields: Record<string, unknown>) => lines.push(fields);

		await partsOf(
			[row("2", "sums.csv"), row("3", "sums.csv")],
			Buffer.from(mail),
			{
				messageId: "msg-1",
				logger: { warn: log, debug: log },
			},
		);

		assert.deepEqual(
			lines.map(({ messageId, partPath }) => [messageId, partPath]),
			[
				["msg-1", "2"],
				["msg-1", "3"],
			],
		);
		assert.doesNotMatch(inspect(lines), /plan\.pdf|sums\.csv/);
	});
});

/* -------------------------------------------------------------------- */
/* Helpers                                                              */
/* -------------------------------------------------------------------- */

const randomTag = (rng: { int: (n: number) => number }): string => {
	const letters = "abcdefghijklmnopqrstuvwxyz";
	let s = "";
	for (let i = 0; i < 6; i++) s += letters[rng.int(letters.length)];
	return s;
};
