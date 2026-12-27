import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planDeleteFanOut, shapeScheduledDelete } from "./invitations.js";
import { parsedOrThrow } from "./scheduling.js";

describe("planDeleteFanOut", () => {
	it("cancels the event for each guest when it is gone", () => {
		assert.deepEqual(
			planDeleteFanOut(true, ["ann@example.com", "ann@example.com"]),
			{
				method: "Cancel",
				recipients: ["ann@example.com"],
			},
		);
	});

	it("sends the shortened series when one occurrence goes", () => {
		assert.deepEqual(planDeleteFanOut(false, ["ann@example.com"]), {
			method: "Request",
			recipients: ["ann@example.com"],
		});
	});
});

describe("shapeScheduledDelete", () => {
	const ANN = "ann@example.com";
	const sequenceAfter = async (...people: string[]): Promise<unknown> => {
		const icalData = [
			"BEGIN:VCALENDAR",
			"BEGIN:VEVENT",
			"UID:series",
			"DTSTART:20260902T100000Z",
			"RRULE:FREQ=DAILY",
			"SEQUENCE:3",
			...people,
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");
		const left = await shapeScheduledDelete(
			{ kind: "Replace", icalData },
			await parsedOrThrow(icalData),
			[{ accountId: "account", email: ANN, syncedServices: ["Mail"] }],
		);
		assert.ok(left.kind === "Replace");
		const { master } = await parsedOrThrow(left.icalData);
		return master.getFirstPropertyValue("sequence");
	};

	it("raises the SEQUENCE of the person's own series, also while nobody is invited", async () => {
		assert.equal(
			await sequenceAfter(
				`ORGANIZER:mailto:${ANN}`,
				"ATTENDEE:mailto:bob@example.com",
			),
			4,
		);
		assert.equal(await sequenceAfter(), 4);
	});

	it("leaves the SEQUENCE of somebody else's series to its organizer", async () => {
		assert.equal(
			await sequenceAfter(
				"ORGANIZER:mailto:bob@example.com",
				`ATTENDEE:mailto:${ANN}`,
			),
			3,
		);
	});
});
