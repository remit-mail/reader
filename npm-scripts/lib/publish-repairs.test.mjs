import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { needsRepair } from "./publish-repairs.mjs";

const tagged = new Map([
	["@remit/data-ports", "3.0.0"],
	["@remit/sqs-client", "0.0.89"],
]);

describe("needsRepair", () => {
	it("repairs a tagged version npm does not have", () => {
		assert.equal(needsRepair(undefined, tagged), true);
	});

	it("repairs a package that pins a sibling from before the last tag", () => {
		const dependencies = { "@remit/data-ports": "2.20.1" };
		assert.equal(needsRepair({ dependencies }, tagged), true);
		assert.equal(needsRepair({ peerDependencies: dependencies }, tagged), true);
	});

	it("leaves a package alone when its siblings are current", () => {
		const dependencies = {
			"@remit/data-ports": "3.0.0",
			"@remit/ui": "0.0.255",
			zod: "^4.0.0",
		};
		assert.equal(needsRepair({ dependencies }, tagged), false);
		assert.equal(needsRepair({}, tagged), false);
	});
});
