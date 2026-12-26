import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	changedAtProvider,
	compareEventVersions,
	keepMine,
} from "./compare.js";
import { AMSTERDAM_VTIMEZONE, ical, singleEvent } from "./fixtures.js";

type Lines = Record<string, string>;

/** Property lines by name, so a version is written as what it does differently. */
const event = (lines: Lines): string =>
	singleEvent(
		...Object.entries(lines)
			.filter(([, value]) => value !== "")
			.map(([name, value]) => name.split("#")[0] + value),
	);

const SINGLE: Lines = {
	SUMMARY: ":Lunch",
	DTSTART: ";TZID=Europe/Amsterdam:20261224T100000",
	DTEND: ";TZID=Europe/Amsterdam:20261224T110000",
};

const SERIES: Lines = {
	SUMMARY: ":Stand-up",
	DTSTART: ";TZID=Europe/Amsterdam:20261207T090000",
	DTEND: ";TZID=Europe/Amsterdam:20261207T093000",
	RRULE: ":FREQ=WEEKLY;BYDAY=MO",
};

/** One date of `SERIES`, as a part of its own. */
const ONE_DATE: Lines = {
	...SERIES,
	"RECURRENCE-ID": ";TZID=Europe/Amsterdam:20261214T090000",
	DTSTART: ";TZID=Europe/Amsterdam:20261214T090000",
	DTEND: ";TZID=Europe/Amsterdam:20261214T093000",
	RRULE: "",
};

/** The outcome of each changed field, by its kind or the guest's address. */
const compareTexts = async (
	before: string,
	mine: string,
	theirs: string,
): Promise<Record<string, string>> => {
	const compared = await compareEventVersions(
		{ before, mine, theirs },
		"Europe/Amsterdam",
	);
	if (!compared.ok) throw new Error(compared.error.message);
	return Object.fromEntries(
		compared.value.map(({ field, outcome }) => [
			field.kind === "Guest" ? field.email : field.kind,
			outcome,
		]),
	);
};

const compare = (
	base: Lines,
	mine: Lines,
	theirs: Lines,
): Promise<Record<string, string>> =>
	compareTexts(
		event(base),
		event({ ...base, ...mine }),
		event({ ...base, ...theirs }),
	);

/** Whether a field written in two ways is one value: then nothing changed. */
const isSame = async (base: Lines, one: Lines, other: Lines) =>
	Object.keys(await compare({ ...base, ...one }, other, one)).length === 0;

const at = (time: string): string => `;TZID=Europe/Amsterdam:${time}`;

describe("what happens to a field the person changed", () => {
	it("sends it when the provider has the old value", async () => {
		assert.deepEqual(await compare(SINGLE, { SUMMARY: ":Dinner" }, {}), {
			Summary: "Send",
		});
	});

	it("sees that it landed when the provider has the new value", async () => {
		const dinner = { SUMMARY: ":Dinner" };
		assert.deepEqual(await compare(SINGLE, dinner, dinner), {
			Summary: "Landed",
		});
	});

	it("asks when the provider has a third value", async () => {
		assert.deepEqual(
			await compare(SINGLE, { SUMMARY: ":Dinner" }, { SUMMARY: ":Brunch" }),
			{ Summary: "Conflict" },
		);
	});

	it("leaves a field alone that only the provider changed", async () => {
		assert.deepEqual(
			await compare(
				SINGLE,
				{ SUMMARY: ":Dinner" },
				{
					LOCATION: ":Canteen",
					DTSTART: at("20261224T140000"),
					DTEND: at("20261224T150000"),
				},
			),
			{ Summary: "Send" },
		);
	});

	it("covers place, notes, status and busy or free", async () => {
		assert.deepEqual(
			await compare(
				SINGLE,
				{
					LOCATION: ":Canteen",
					DESCRIPTION: ":Bring soup",
					STATUS: ":TENTATIVE",
					TRANSP: ":TRANSPARENT",
				},
				{ LOCATION: ":Roof", DESCRIPTION: ":Bring soup" },
			),
			{
				Location: "Conflict",
				Description: "Landed",
				Status: "Send",
				Transparency: "Send",
			},
		);
	});

	it("asks when the event was called off at the provider", async () => {
		assert.deepEqual(
			await compare(
				SINGLE,
				{ SUMMARY: ":Dinner", ATTENDEE: ":mailto:bob@example.com" },
				{ STATUS: ":CANCELLED" },
			),
			{ Summary: "Conflict", "bob@example.com": "Conflict" },
		);
	});

	it("refuses a version it can't read, and one with more than one part", async () => {
		const whole = event(SINGLE);
		const both = whole.replace(
			"END:VCALENDAR",
			`${whole.match(/BEGIN:VEVENT.*END:VEVENT/s)?.[0]}\r\nEND:VCALENDAR`,
		);
		for (const theirs of ["", event({ ...SINGLE, DTSTART: "" }), both]) {
			const compared = await compareEventVersions(
				{ before: whole, mine: whole, theirs },
				"Europe/Amsterdam",
			);
			assert.equal(compared.ok, false);
		}
	});
});

describe("text written in another way", () => {
	it("is the same text", async () => {
		const long = "a long line of notes ".repeat(8).trim();
		const same: [string, string][] = [
			[":one\\ntwo", ":one\\Ntwo"],
			[":soup\\, bread", ":soup, bread"],
			[":Café", ":Cafe\u0301"],
			[":soup", ":soup \\n"],
			["", ":"],
			[`:${long}`, `:${long.slice(0, 60)}\r\n ${long.slice(60)}`],
		];
		for (const [one, other] of same) {
			assert.ok(
				await isSame(SINGLE, { DESCRIPTION: one }, { DESCRIPTION: other }),
				other,
			);
		}
	});

	it("is another text with other capitals or words apart", async () => {
		for (const other of [":Lunch", ":l unch"]) {
			assert.equal(
				await isSame(SINGLE, { SUMMARY: ":lunch" }, { SUMMARY: other }),
				false,
			);
		}
	});

	it("reads a status that isn't there as its default", async () => {
		assert.ok(
			await isSame(SINGLE, {}, { STATUS: ":CONFIRMED", TRANSP: ":OPAQUE" }),
		);
	});
});

describe("times", () => {
	it("is one moment in another zone, as a length, or by another zone name", async () => {
		const same: [Lines, Lines][] = [
			[SINGLE, { DTSTART: ":20261224T090000Z", DTEND: ":20261224T100000Z" }],
			[SINGLE, { DTSTART: ":20261224T100000", DTEND: ":20261224T110000" }],
			[SINGLE, { DTEND: "", DURATION: ":PT1H" }],
			[SINGLE, { DTSTART: ";TZID=Asia/Kolkata:20261224T143000" }],
			[
				{ DTSTART: ";TZID=Asia/Calcutta:20261224T143000" },
				{ DTSTART: ";TZID=Asia/Kolkata:20261224T143000" },
			],
			[
				{ DTSTART: ";VALUE=DATE:20261224", DTEND: "" },
				{ DTEND: ";VALUE=DATE:20261225" },
			],
		];
		for (const [one, other] of same) {
			assert.ok(await isSame(SINGLE, one, other), JSON.stringify(other));
		}
	});

	it("reads a zone the event brings along", async () => {
		const mine = event(SINGLE);
		const withZone = mine.replace(
			"BEGIN:VEVENT",
			[...AMSTERDAM_VTIMEZONE, "BEGIN:VEVENT"].join("\r\n"),
		);
		assert.deepEqual(await compareTexts(withZone, mine, withZone), {});
	});

	it("tells a whole day from its midnight", async () => {
		assert.equal(
			await isSame(
				SINGLE,
				{ DTSTART: ";VALUE=DATE:20261224", DTEND: ";VALUE=DATE:20261225" },
				{ DTSTART: at("20261224T000000"), DTEND: at("20261225T000000") },
			),
			false,
		);
	});

	it("asks when the provider's zone is one nobody knows", async () => {
		assert.deepEqual(
			await compare(
				SINGLE,
				{ DTSTART: at("20261224T093000") },
				{ DTSTART: ";TZID=Office:20261224T093000" },
			),
			{ Start: "Conflict" },
		);
	});

	it("keeps an end and a start that two people changed", async () => {
		assert.deepEqual(
			await compare(
				SINGLE,
				{ DTEND: at("20261224T120000") },
				{ DTSTART: at("20261224T093000") },
			),
			{ End: "Send" },
		);
	});

	it("asks when together they would end before they start", async () => {
		assert.deepEqual(
			await compare(
				SINGLE,
				{ DTEND: at("20261224T103000") },
				{ DTSTART: at("20261224T104500") },
			),
			{ End: "Conflict" },
		);
		assert.deepEqual(
			await compare(
				SINGLE,
				{ DTSTART: at("20261224T104500") },
				{ DTEND: at("20261224T103000") },
			),
			{ Start: "Conflict" },
		);
	});

	it("asks when both sides moved the event", async () => {
		assert.deepEqual(
			await compare(
				SINGLE,
				{ DTSTART: at("20261224T140000"), DTEND: at("20261224T150000") },
				{ DTSTART: at("20261224T140000"), DTEND: at("20261224T160000") },
			),
			{ Start: "Landed", End: "Conflict" },
		);
	});

	it("keeps the zone of a series, because its summer differs", async () => {
		const inUtc = { DTSTART: ":20261207T080000Z", DTEND: ":20261207T083000Z" };
		assert.equal(await isSame(SERIES, {}, inUtc), false);
		assert.deepEqual(await compare(SERIES, inUtc, {}), {
			Start: "Send",
			End: "Send",
		});
	});

	it("reads two names of one zone as one, and no zone in a short name", async () => {
		const daily = (zone: string): Lines => ({
			DTSTART: `;TZID=${zone}:20261224T143000`,
			DTEND: `;TZID=${zone}:20261224T153000`,
			RRULE: ":FREQ=DAILY",
		});
		const sameZone = (one: string, other: string) =>
			isSame(SINGLE, daily(one), daily(other));

		assert.ok(await sameZone("Asia/Calcutta", "Asia/Kolkata"));
		assert.ok(await sameZone("BST", "BST"));
		assert.ok(!(await sameZone("BST", "Asia/Dhaka")));
	});
});

describe("repeat rules", () => {
	const isSameRule = (one: string, other: string, base = SERIES) =>
		isSame(base, { RRULE: one }, { RRULE: other });

	it("is the same rule in another order, or with what the start says already", async () => {
		const same: [string, string][] = [
			[":FREQ=WEEKLY;BYDAY=MO,WE", ":BYDAY=WE,MO;FREQ=WEEKLY;INTERVAL=1"],
			[":FREQ=WEEKLY", ":FREQ=WEEKLY;BYDAY=MO;WKST=SU"],
			[":FREQ=WEEKLY;INTERVAL=2", ":FREQ=WEEKLY;INTERVAL=2;WKST=SU"],
			[":FREQ=MONTHLY", ":FREQ=MONTHLY;BYMONTHDAY=7"],
			[":FREQ=MONTHLY;BYDAY=1MO", ":FREQ=MONTHLY;BYDAY=+1MO"],
			[":FREQ=YEARLY", ":FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=7"],
		];
		for (const [one, other] of same) {
			assert.ok(await isSameRule(one, other), other);
		}
	});

	it("is another rule when a date can differ", async () => {
		const others: [string, string][] = [
			[":FREQ=WEEKLY", ":FREQ=WEEKLY;INTERVAL=2"],
			[":FREQ=WEEKLY", ":FREQ=WEEKLY;COUNT=5"],
			[
				":FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU",
				":FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU;WKST=SU",
			],
			[":FREQ=WEEKLY;COUNT=4", ":FREQ=WEEKLY;UNTIL=20261228T080000Z"],
		];
		for (const [one, other] of others) {
			assert.equal(await isSameRule(one, other), false, other);
		}
	});

	it("ends at one moment, however that is written", async () => {
		const inUtc = ":FREQ=WEEKLY;UNTIL=20261228T080000Z";
		assert.ok(await isSameRule(inUtc, ":FREQ=WEEKLY;UNTIL=20261228T090000"));
		// Calendars disagree on whether a day as the end includes that day.
		assert.equal(await isSameRule(inUtc, ":FREQ=WEEKLY;UNTIL=20261228"), false);
	});

	it("asks when both sides changed the rule, also when only its end moved", async () => {
		const base = { ...SERIES, RRULE: ":FREQ=WEEKLY;UNTIL=20261228T225959Z" };
		assert.deepEqual(
			await compare(
				base,
				{ RRULE: ":FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261228T225959Z" },
				{ RRULE: ":FREQ=WEEKLY;UNTIL=20261230T225959Z" },
			),
			{ RecurrenceRule: "Conflict" },
		);
	});

	it("sends a rule, and a series that stops repeating", async () => {
		for (const RRULE of [":FREQ=DAILY", ""]) {
			assert.deepEqual(await compare(SERIES, { RRULE }, {}), {
				RecurrenceRule: "Send",
			});
		}
	});

	it("asks when one side moved the series and the other changed its rule", async () => {
		const later = {
			DTSTART: at("20261207T100000"),
			DTEND: at("20261207T103000"),
		};
		const daily = { RRULE: ":FREQ=DAILY" };
		assert.deepEqual(await compare(SERIES, later, daily), {
			Start: "Conflict",
			End: "Send",
		});
		assert.deepEqual(await compare(SERIES, daily, later), {
			RecurrenceRule: "Conflict",
		});
		assert.deepEqual(await compare(SERIES, { ...later, ...daily }, daily), {
			Start: "Send",
			End: "Send",
			RecurrenceRule: "Landed",
		});
	});

	it("sends a title to a series that the provider moved", async () => {
		assert.deepEqual(
			await compare(
				SERIES,
				{ SUMMARY: ":Planning" },
				{ DTSTART: at("20261207T083000"), RRULE: ":FREQ=DAILY" },
			),
			{ Summary: "Send" },
		);
	});
});

describe("single dates", () => {
	it("compares one date of a series as an event of its own", async () => {
		assert.deepEqual(
			await compare(
				ONE_DATE,
				{ DTSTART: ":20261214T100000Z", DTEND: ":20261214T103000Z" },
				{ DTSTART: at("20261214T110000"), SUMMARY: ":Planning" },
			),
			{ Start: "Landed", End: "Send" },
		);
		assert.deepEqual(
			await compare(
				ONE_DATE,
				{ SUMMARY: ":Retro" },
				{ SUMMARY: ":Planning", DTSTART: ":20261214T080000Z" },
			),
			{ Summary: "Conflict" },
		);
	});

	const first = { EXDATE: at("20261214T090000") };
	const second = { EXDATE: at("20261221T090000") };

	it("doesn't take a left-out date that the provider keeps apart for a change", async () => {
		assert.deepEqual(
			await compare(
				{ ...SERIES, ...first },
				{ RRULE: ":FREQ=DAILY" },
				{ EXDATE: "" },
			),
			{ RecurrenceRule: "Send" },
		);
	});

	it("asks before a new rule or start brings back a date the provider left out", async () => {
		assert.deepEqual(await compare(SERIES, { RRULE: ":FREQ=DAILY" }, first), {
			RecurrenceRule: "Conflict",
		});
		assert.deepEqual(
			await compare(SERIES, { DTSTART: at("20261207T083000") }, first),
			{ Start: "Conflict" },
		);
		assert.deepEqual(await compare(SERIES, { SUMMARY: ":Planning" }, first), {
			Summary: "Send",
		});
	});

	it("takes left-out dates along when the series moves", async () => {
		const moved = {
			DTSTART: at("20261207T100000"),
			DTEND: at("20261207T103000"),
			EXDATE: at("20261214T100000"),
		};
		const base = { ...SERIES, ...first };
		for (const EXDATE of [first.EXDATE, ""]) {
			assert.deepEqual(await compare(base, moved, { EXDATE }), {
				Start: "Send",
				End: "Send",
				RecurrenceRule: "Send",
			});
		}
		assert.deepEqual(await compare(base, moved, moved), {
			Start: "Landed",
			End: "Landed",
			RecurrenceRule: "Landed",
		});
		// A date kept apart may still be at its old time.
		assert.deepEqual(await compare(base, moved, { ...moved, EXDATE: "" }), {
			Start: "Landed",
			End: "Landed",
			RecurrenceRule: "Send",
		});
	});

	it("sends left-out dates along with another zone, also at the same moments", async () => {
		const berlin = (time: string) => `;TZID=Europe/Berlin:${time}`;
		const mine = {
			DTSTART: berlin("20261207T090000"),
			DTEND: berlin("20261207T093000"),
			EXDATE: berlin("20261214T090000"),
		};
		const base = { ...SERIES, ...first };
		assert.deepEqual(await compare(base, mine, { EXDATE: "" }), {
			Start: "Send",
			End: "Send",
			RecurrenceRule: "Send",
		});
		assert.deepEqual(await compare(base, mine, { ...mine, EXDATE: "" }), {
			Start: "Landed",
			End: "Landed",
			RecurrenceRule: "Send",
		});
		assert.deepEqual(await compare(base, mine, mine), {
			Start: "Landed",
			End: "Landed",
			RecurrenceRule: "Landed",
		});
	});

	it("doesn't count left-out dates of an event that doesn't repeat", async () => {
		const later = {
			DTSTART: at("20261207T100000"),
			DTEND: at("20261207T103000"),
		};
		const once = { ...SERIES, ...first, RRULE: "" };
		assert.deepEqual(await compare(once, later, { EXDATE: "" }), {
			Start: "Send",
			End: "Send",
		});
		const stopped = { ...later, RRULE: "" };
		assert.deepEqual(
			await compare({ ...SERIES, ...first }, stopped, {
				...stopped,
				EXDATE: "",
			}),
			{ Start: "Landed", End: "Landed", RecurrenceRule: "Landed" },
		);
	});

	it("sends a date that was left out while the series moved", async () => {
		const later = {
			DTSTART: at("20261207T100000"),
			DTEND: at("20261207T103000"),
		};
		const mine = { ...later, EXDATE: at("20261214T100000") };
		assert.deepEqual(await compare(SERIES, mine, {}), {
			Start: "Send",
			End: "Send",
			RecurrenceRule: "Send",
		});
		assert.deepEqual(await compare(SERIES, mine, later), {
			Start: "Landed",
			End: "Landed",
			RecurrenceRule: "Send",
		});
		// One left-out date moved along, and the person took out another.
		const both = { ...later, EXDATE: at("20261214T100000,20261221T100000") };
		const base = {
			...SERIES,
			EXDATE: at("20261214T090000,20270104T090000"),
		};
		assert.deepEqual(await compare(base, both, { ...later, EXDATE: "" }), {
			Start: "Landed",
			End: "Landed",
			RecurrenceRule: "Send",
		});
		assert.deepEqual(await compare({ ...SERIES, ...first }, both, mine), {
			Start: "Landed",
			End: "Landed",
			RecurrenceRule: "Send",
		});
	});

	it("doesn't take one left-out date for another when the series stays", async () => {
		assert.deepEqual(
			await compare({ ...SERIES, ...first }, second, { EXDATE: "" }),
			{ RecurrenceRule: "Send" },
		);
		const shorter = { RRULE: ":FREQ=WEEKLY;UNTIL=20261227T225959Z" };
		assert.deepEqual(
			await compare(
				{ ...SERIES, EXDATE: at("20270104T090000") },
				{ ...shorter, ...second },
				{ ...shorter, EXDATE: "" },
			),
			{ RecurrenceRule: "Send" },
		);
	});

	it("sends a left-out date that another one was before the series moved", async () => {
		const later = {
			DTSTART: at("20261208T090000"),
			DTEND: at("20261208T093000"),
		};
		// Kept apart by the provider, or still listed at its old time.
		for (const EXDATE of ["", at("20261209T090000")]) {
			assert.deepEqual(
				await compare(
					{ ...SERIES, RRULE: ":FREQ=DAILY", EXDATE: at("20261209T090000") },
					{ ...later, EXDATE: at("20261209T090000,20261210T090000") },
					{ ...later, EXDATE },
				),
				{ Start: "Landed", End: "Landed", RecurrenceRule: "Send" },
			);
		}
	});

	it("sends a left-out date in a zone nobody knows", async () => {
		const office = (times: string) => `;TZID=W. Europe Standard Time:${times}`;
		const base = {
			...SERIES,
			DTSTART: office("20261207T090000"),
			DTEND: office("20261207T093000"),
			EXDATE: office("20261214T090000"),
		};
		const mine = { EXDATE: office("20261214T090000,20261221T090000") };
		assert.deepEqual(await compare(base, mine, {}), { RecurrenceRule: "Send" });
	});

	it("sends a date the person left out", async () => {
		assert.deepEqual(await compare(SERIES, first, {}), {
			RecurrenceRule: "Send",
		});
		assert.deepEqual(
			await compare(SERIES, first, { EXDATE: ":20261214T080000Z" }),
			{ RecurrenceRule: "Landed" },
		);
		assert.deepEqual(await compare(SERIES, first, second), {
			RecurrenceRule: "Conflict",
		});
	});

	it("compares added dates by their moment", async () => {
		const added = { RDATE: at("20261209T090000,20261210T090000") };
		const inUtc = { RDATE: ":20261210T080000Z,20261209T080000Z" };
		assert.ok(await isSame(SERIES, added, inUtc));
		assert.deepEqual(await compare(SERIES, { RRULE: ":FREQ=DAILY" }, added), {
			RecurrenceRule: "Conflict",
		});
	});
});

describe("guests", () => {
	const bob = (answer: string) => ({
		"ATTENDEE#bob": `;PARTSTAT=${answer}:mailto:bob@example.com`,
	});
	const eve = { "ATTENDEE#eve": ":mailto:eve@example.com" };
	const INVITED = { ...SINGLE, ...bob("NEEDS-ACTION") };
	const NOBODY = { "ATTENDEE#bob": "" };

	it("lets two people add different guests", async () => {
		assert.deepEqual(await compare(SINGLE, bob("NEEDS-ACTION"), eve), {
			"bob@example.com": "Send",
		});
	});

	it("sees a guest who was added at both sides, also when they answered", async () => {
		assert.deepEqual(
			await compare(SINGLE, bob("NEEDS-ACTION"), {
				ATTENDEE:
					";CN=Bob;ROLE=OPT-PARTICIPANT;PARTSTAT=ACCEPTED:MAILTO:Bob@Example.com",
			}),
			{ "bob@example.com": "Landed" },
		);
	});

	it("takes a guest off the list, also when they answered since", async () => {
		assert.deepEqual(await compare(INVITED, NOBODY, bob("ACCEPTED")), {
			"bob@example.com": "Send",
		});
		assert.deepEqual(await compare(INVITED, NOBODY, NOBODY), {
			"bob@example.com": "Landed",
		});
	});

	it("compares an answer", async () => {
		const outcomes = [
			["NEEDS-ACTION", "Send"],
			["accepted", "Landed"],
			["DECLINED", "Conflict"],
		] as const;
		for (const [answer, outcome] of outcomes) {
			assert.deepEqual(
				await compare(INVITED, bob("ACCEPTED"), bob(answer)),
				{ "bob@example.com": outcome },
				answer,
			);
		}
		assert.deepEqual(await compare(INVITED, bob("ACCEPTED"), NOBODY), {
			"bob@example.com": "Conflict",
		});
	});

	it("sends another answer to a provider that asks again", async () => {
		assert.deepEqual(
			await compare(
				{ ...SINGLE, ...bob("ACCEPTED") },
				bob("DECLINED"),
				bob("NEEDS-ACTION"),
			),
			{ "bob@example.com": "Send" },
		);
	});

	it("leaves the answers and names of other guests alone", async () => {
		assert.deepEqual(
			await compare(
				INVITED,
				{
					SUMMARY: ":Dinner",
					"ATTENDEE#bob": ";CN=Bob:mailto:bob@example.com",
				},
				bob("DECLINED"),
			),
			{ Summary: "Send" },
		);
	});

	it("never takes the organizer off their own event", async () => {
		const organizer = { ORGANIZER: ":mailto:ada@example.com" };
		const listed = {
			"ATTENDEE#ada": ";PARTSTAT=ACCEPTED:mailto:ada@example.com",
		};
		assert.deepEqual(
			await compare(
				{ ...SINGLE, ...listed },
				{ ...organizer, "ATTENDEE#ada": "", ...eve },
				{},
			),
			{ "eve@example.com": "Send" },
		);
	});
});

describe("what changed before a delete", () => {
	const changed = async (before: Lines, theirs: Lines) => {
		const read = await changedAtProvider(
			{ before: event(before), theirs: event({ ...before, ...theirs }) },
			"Europe/Amsterdam",
		);
		if (!read.ok) throw new Error(read.error.message);
		return read.value;
	};
	const guest = (answer: string) => ({
		ATTENDEE: `;PARTSTAT=${answer}:mailto:bob@example.com`,
	});

	it("is nothing for an answer or another way of writing", async () => {
		assert.deepEqual(
			await changed(
				{ ...SINGLE, ...guest("NEEDS-ACTION") },
				{ ...guest("ACCEPTED"), DTSTART: ":20261224T090000Z" },
			),
			[],
		);
	});

	it("is every other field and guest", async () => {
		assert.deepEqual(
			await changed(SERIES, {
				SUMMARY: ":Planning",
				EXDATE: at("20261214T090000"),
				...guest("NEEDS-ACTION"),
			}),
			[
				{ kind: "Summary" },
				{ kind: "RecurrenceRule" },
				{ kind: "Guest", email: "bob@example.com" },
			],
		);
	});

	it("refuses a version it can't read", async () => {
		const compared = await changedAtProvider(
			{ before: event(SINGLE), theirs: ical("BEGIN:VCALENDAR") },
			"Europe/Amsterdam",
		);
		assert.equal(compared.ok, false);
	});
});

describe("the person keeps theirs", () => {
	/** What is left between the kept version and one that is written out. */
	const kept = async (base: Lines, mine: Lines, theirs: Lines) => {
		const result = await keepMine(
			{
				before: event(base),
				mine: event({ ...base, ...mine }),
				theirs: event({ ...base, ...theirs }),
			},
			"Europe/Amsterdam",
		);
		if (!result.ok) throw new Error(result.error.message);
		return result.value;
	};
	const assertKept = async (
		[base, mine, theirs]: [Lines, Lines, Lines],
		expected: Lines,
	) => {
		const text = await kept(base, mine, theirs);
		assert.ok(text);
		const wanted = event({ ...base, ...expected });
		assert.deepEqual(await compareTexts(wanted, text, wanted), {});
	};

	it("keeps a field that only the provider changed", () =>
		assertKept(
			[
				SINGLE,
				{ SUMMARY: ":Dinner" },
				{ SUMMARY: ":Brunch", LOCATION: ":Hall" },
			],
			{ SUMMARY: ":Dinner", LOCATION: ":Hall" },
		));

	it("empties a field that the person emptied", () => {
		const base = { ...SINGLE, LOCATION: ":Hall" };
		return assertKept([base, { LOCATION: "" }, { LOCATION: ":Attic" }], {
			LOCATION: "",
		});
	});

	it("takes the whole time from the person when both moved it", () => {
		const mine = { DTSTART: at("20261224T093000") };
		const theirs = {
			DTSTART: at("20261224T140000"),
			DTEND: at("20261224T150000"),
		};
		return assertKept([SINGLE, mine, theirs], mine);
	});

	it("keeps the provider's rule when the person only changed the title", () => {
		const rule = { RRULE: ":FREQ=WEEKLY;BYDAY=TU" };
		return assertKept([SERIES, { SUMMARY: ":Sync" }, rule], {
			SUMMARY: ":Sync",
			...rule,
		});
	});

	it("changes the guests one by one", () => {
		const base = {
			...SINGLE,
			ORGANIZER: ":mailto:ada@example.com",
			"ATTENDEE#1": ":mailto:bob@example.com",
			"ATTENDEE#2": ":mailto:cy@example.com",
		};
		const mine = {
			"ATTENDEE#1": "",
			"ATTENDEE#3": ":mailto:dee@example.com",
		};
		const answered = {
			"ATTENDEE#2": ";PARTSTAT=ACCEPTED:mailto:cy@example.com",
		};
		return assertKept([base, mine, answered], { ...mine, ...answered });
	});

	it("has nothing to keep when the provider has it all", async () => {
		const mine = { SUMMARY: ":Dinner" };
		assert.equal(await kept(SINGLE, mine, mine), null);
	});
});
