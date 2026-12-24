import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MessageDescription } from "@remit/data-ports";
import { type CascadeEntity, collectMessageChildEntities } from "./cascade.js";

const messageWithChildren = {
	messageFlag: [{ messageFlagId: "flag-1" }],
	envelope: [{ envelopeId: "env-1" }],
	messageReference: [{ messageReferenceId: "ref-1" }],
	envelopeAddress: [{ envelopeAddressId: "ea-1" }],
	bodyPart: [{ bodyPartId: "bp-1" }],
	bodyPartParameter: [{ bodyPartParameterId: "bpp-1" }],
	rawMessageStorage: [{ rawStorageId: "rms-1" }],
} as unknown as MessageDescription;

describe("collectMessageChildEntities", () => {
	it("expands the seven child entities of one message", () => {
		const entities: CascadeEntity[] = [];
		collectMessageChildEntities(entities, messageWithChildren);

		const byType = entities.map((e) => e.entityType);
		assert.deepEqual(byType, [
			"MessageFlag",
			"Envelope",
			"MessageReference",
			"EnvelopeAddress",
			"BodyPart",
			"BodyPartParameter",
			"RawMessageStorage",
		]);
	});

	it("appends nothing when every child list is empty", () => {
		const entities: CascadeEntity[] = [];
		collectMessageChildEntities(entities, {
			messageFlag: [],
			envelope: [],
			messageReference: [],
			envelopeAddress: [],
			bodyPart: [],
			bodyPartParameter: [],
			rawMessageStorage: [],
		} as unknown as MessageDescription);
		assert.equal(entities.length, 0);
	});
});
