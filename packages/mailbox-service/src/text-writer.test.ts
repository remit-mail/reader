import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TextWriter } from "./text-writer.js";

describe("a text of nested blocks", () => {
	it("keeps every word and one quote mark once its margins have no room left", () => {
		const writer = new TextWriter(/ +/g, 4);
		writer.openQuote(1);
		writer.openQuote(1);
		for (const line of ["one", "two", "three"]) {
			writer.text(line);
			writer.breakLine();
		}

		assert.equal(writer.toString(), "> > one\n> > two\n> three");
	});
});
