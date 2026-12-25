import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	attendeesOf,
	CANCELLED_DATE_PARAMETER,
	expandCalendar,
	organizerOf,
	type ParsedCalendar,
	parseCalendar,
	projectCalendar,
} from "@remit/calendar-service";
import type { GoogleEvent, GoogleTime } from "./event.js";
import { fromICalendar, toICalendar } from "./translate.js";

const CALENDAR = "ada@example.com";
const AMSTERDAM = "Europe/Amsterdam";

const at = (dateTime: string, timeZone = AMSTERDAM): GoogleTime => ({
	dateTime,
	timeZone,
});

/** An event the way Google's API returns one, with the fields it always has. */
const event = (fields: GoogleEvent = {}): GoogleEvent => ({
	kind: "calendar#event",
	etag: '"3541234567890000"',
	id: "4f2k9r1m7c3q8v5t0a6h2j9d1s",
	status: "confirmed",
	htmlLink: "https://www.google.com/calendar/event?eid=NGYyazlyMW03",
	created: "2026-02-10T08:15:30.000Z",
	updated: "2026-02-11T10:20:45.123Z",
	summary: "Budget",
	creator: { email: CALENDAR, self: true },
	organizer: { email: CALENDAR, self: true },
	start: at("2026-03-10T10:00:00+01:00"),
	end: at("2026-03-10T11:30:00+01:00"),
	iCalUID: "4f2k9r1m7c3q8v5t0a6h2j9d1s@google.com",
	sequence: 1,
	reminders: { useDefault: true },
	eventType: "default",
	...fields,
});

/** Takes the event to iCalendar and back, and gives the iCalendar. */
const roundTrip = (
	sample: GoogleEvent,
	how?: { withoutSeries?: boolean },
): string => {
	const { icalData } = toICalendar(sample, CALENDAR, how);
	assert.deepEqual(fromICalendar(icalData), sample);
	return icalData;
};

const parsed = async (icalData: string): Promise<ParsedCalendar> => {
	const calendar = await parseCalendar(icalData);
	assert.ok(calendar.ok, JSON.stringify(calendar));
	return calendar.value;
};

/** When remit shows the event. The zone of the calendar is one no sample uses. */
const shown = async (icalData: string): Promise<string[]> =>
	expandCalendar(await parsed(icalData), "Pacific/Auckland").occurrences.map(
		({ startAt }) => startAt,
	);

const unfolded = (icalData: string): string =>
	icalData.replace(/\r\n[ \t]/g, "");

describe("a single event", () => {
	it("keeps every field, and remit reads the same event", async () => {
		const icalData = roundTrip(
			event({
				description: "Agenda:\n<b>numbers</b>; dates, C:\\new",
				location: "Room 4, Main St 1",
				status: "tentative",
				transparency: "transparent",
				visibility: "private",
			}),
		);

		const projection = projectCalendar(await parsed(icalData), "");
		assert.ok(projection.ok);
		assert.deepEqual(projection.value, {
			icalUid: "4f2k9r1m7c3q8v5t0a6h2j9d1s@google.com",
			dtStart: "2026-03-10T10:00:00+01:00",
			dtEnd: "2026-03-10T11:30:00+01:00",
			allDay: false,
			zoneCertainty: "Explicit",
			summary: "Budget",
			status: "Tentative",
			transparency: "Transparent",
			hasRecurrence: false,
			sequence: 1,
		});
	});

	it("keeps the fields iCalendar has no place for, also ones Google adds later", () => {
		roundTrip(
			event({
				colorId: "7",
				visibility: "default",
				reminders: {
					useDefault: false,
					overrides: [{ method: "popup", minutes: 10 }],
				},
				attachments: [
					{
						fileUrl: "https://drive.google.com/open?id=1a2b3c",
						title: "Plan; draft, 2",
						mimeType: "application/pdf",
					},
				],
				extendedProperties: { private: { a: "1\r\n2" }, shared: { b: "é" } },
				source: { url: "https://example.com/?a=1,2;3", title: "Mail" },
				eventType: "focusTime",
				focusTimeProperties: { autoDeclineMode: "declineNone" },
				guestsCanInviteOthers: false,
				somethingNew: { nested: [1, null, "x"] },
			}),
		);
	});

	it("has neither a title nor a guest when Google has none", () => {
		const { summary: _, ...untitled } = event();

		roundTrip(untitled);
	});

	it("gives back what a person made of it", () => {
		const { icalData } = toICalendar(
			event({
				description: "Old",
				hangoutLink: "https://meet.google.com/abc-defg-hij",
			}),
			CALENDAR,
		);
		const edited = icalData
			.replace("SUMMARY:Budget", "SUMMARY:Forecast")
			.replace("DESCRIPTION:Old\r\n", "")
			.replace(/DTSTART.*\r\n/, "DTSTART;TZID=Asia/Tokyo:20260310T180000\r\n")
			.replace(/DTEND.*\r\n/, "DTEND:20260310T100000Z\r\n");

		const back = fromICalendar(edited);

		assert.equal(back.summary, "Forecast");
		assert.equal("description" in back, false);
		assert.deepEqual(back.start, at("2026-03-10T18:00:00+09:00", "Asia/Tokyo"));
		assert.deepEqual(back.end, at("2026-03-10T10:00:00+00:00", "UTC"));
		assert.equal(back.hangoutLink, "https://meet.google.com/abc-defg-hij");
	});

	it("has one kind of line break and no control characters", () => {
		const { icalData } = toICalendar(
			event({ description: "a\r\nb\u000bc" }),
			CALENDAR,
		);

		assert.equal(fromICalendar(icalData).description, "a\nbc");
	});
});

describe("the time of an event", () => {
	it("is a day, with the end after the last one", async () => {
		const icalData = roundTrip(
			event({ start: { date: "2026-03-10" }, end: { date: "2026-03-12" } }),
		);

		assert.match(icalData, /DTSTART;VALUE=DATE:20260310\r\n/);
		assert.match(icalData, /DTEND;VALUE=DATE:20260312\r\n/);
	});

	it("can start in one zone and end in another", async () => {
		const icalData = roundTrip(
			event({
				start: at("2026-07-01T10:15:00+02:00"),
				end: at("2026-07-01T12:40:00-04:00", "America/New_York"),
			}),
		);

		assert.deepEqual(await shown(icalData), ["2026-07-01T08:15:00Z"]);
	});

	it("is the same moment when Google writes it on the clock of the calendar", () => {
		const { icalData } = toICalendar(
			event({ start: at("2026-07-01T10:00:00+02:00", "America/New_York") }),
			CALENDAR,
		);

		assert.match(
			icalData,
			/DTSTART;TZID=America\/New_York:20260701T040000\r\n/,
		);
		assert.deepEqual(
			fromICalendar(icalData).start,
			at("2026-07-01T04:00:00-04:00", "America/New_York"),
		);
	});

	it("needs no zone, and can have one that goes by two names", async () => {
		for (const start of [
			{ dateTime: "2026-03-10T09:00:00+00:00" },
			at("2026-03-10T09:00:00+00:00", "UTC"),
			at("2026-03-10T14:30:00+05:30", "Asia/Kolkata"),
			at("2026-03-10T06:00:00-03:00", "America/Argentina/Buenos_Aires"),
		]) {
			const icalData = roundTrip(event({ start }));

			assert.deepEqual(
				await shown(icalData),
				["2026-03-10T09:00:00Z"],
				JSON.stringify(start),
			);
		}
	});

	it("is the right one of the two when the clock goes back", async () => {
		for (const [offset, moment] of [
			["+02:00", "2026-10-25T00:30:00Z"],
			["+01:00", "2026-10-25T01:30:00Z"],
		] as const) {
			const start = at(`2026-10-25T02:30:00${offset}`);
			const { icalData } = toICalendar(event({ start }), CALENDAR);

			assert.deepEqual(await shown(icalData), [moment]);
			const back = fromICalendar(icalData).start;
			assert.equal(Date.parse(back?.dateTime ?? ""), Date.parse(moment));
			assert.equal(back?.timeZone, AMSTERDAM);
		}
	});

	it("keeps one time right in a zone it can't read, and stops at a series there", () => {
		const start = at("2026-03-10T09:00:00+00:00", "Mars/Olympus");
		roundTrip(event({ start }));

		const recurrence = ["RRULE:FREQ=WEEKLY"];
		assert.throws(
			() => toICalendar(event({ start, recurrence }), CALENDAR),
			/Mars/,
		);
		const greenwich = at("2026-03-10T09:00:00+00:00", "GMT");
		roundTrip(event({ start: greenwich, end: greenwich, recurrence }));
	});

	it("stops at a stored time in a zone it can't read", () => {
		const { icalData } = toICalendar(event(), CALENDAR);
		assert.throws(
			() =>
				fromICalendar(
					icalData.replace(/DTSTART;TZID=[^:]+/, "DTSTART;TZID=Mars/Olympus"),
				),
			/Mars/,
		);
	});
});

describe("a series", () => {
	it("keeps its rules and dates as Google wrote them", () => {
		roundTrip(
			event({
				recurrence: [
					"EXDATE;TZID=Europe/Amsterdam:20260317T100000,20260324T100000",
					"RRULE:FREQ=WEEKLY;WKST=SU;UNTIL=20260630T215959Z;INTERVAL=2;BYDAY=TU",
					"RDATE;TZID=America/New_York:20260402T100000",
				],
			}),
		);
		roundTrip(
			event({
				start: { date: "2026-03-10" },
				end: { date: "2026-03-11" },
				recurrence: [
					"RRULE:FREQ=MONTHLY;BYDAY=2TU;COUNT=5",
					"EXDATE;VALUE=DATE:20260414",
				],
			}),
		);
	});

	it("doesn't tell Google how remit marks a cancelled date", () => {
		const recurrence = [
			"RRULE:FREQ=DAILY;COUNT=5",
			"EXDATE;TZID=Europe/Amsterdam:20260311T100000",
		];
		const { icalData } = toICalendar(event({ recurrence }), CALENDAR);
		const marked = icalData.replace(
			"EXDATE;",
			`EXDATE;${CANCELLED_DATE_PARAMETER}=TRUE;`,
		);

		assert.notEqual(marked, icalData);
		assert.deepEqual(fromICalendar(marked), fromICalendar(icalData));
	});

	it("keeps its hour when the clock changes, and its last date", async () => {
		const summer = roundTrip(
			event({
				start: at("2026-03-24T10:00:00+01:00"),
				end: at("2026-03-24T11:00:00+01:00"),
				recurrence: ["RRULE:FREQ=WEEKLY;COUNT=2"],
			}),
		);
		assert.deepEqual(await shown(summer), [
			"2026-03-24T09:00:00Z",
			"2026-03-31T08:00:00Z",
		]);

		const tokyo = roundTrip(
			event({
				start: at("2026-03-01T20:00:00+09:00", "Asia/Tokyo"),
				end: at("2026-03-01T21:00:00+09:00", "Asia/Tokyo"),
				recurrence: ["RRULE:FREQ=DAILY;UNTIL=20260303T145959Z"],
			}),
		);
		assert.deepEqual(await shown(tokyo), [
			"2026-03-01T11:00:00Z",
			"2026-03-02T11:00:00Z",
			"2026-03-03T11:00:00Z",
		]);
	});
});

describe("one date of a series", () => {
	const moved = event({
		id: "4f2k9r1m7c3q8v5t0a6h2j9d1s_20260317T090000Z",
		recurringEventId: "4f2k9r1m7c3q8v5t0a6h2j9d1s",
		originalStartTime: at("2026-03-17T10:00:00+01:00"),
		start: at("2026-03-18T14:00:00+01:00"),
		end: at("2026-03-18T15:00:00+01:00"),
		summary: "Budget, moved",
	});

	it("says which date it replaces", () => {
		const icalData = roundTrip(moved);

		assert.match(
			icalData,
			/RECURRENCE-ID;TZID=Europe\/Amsterdam:20260317T100000/,
		);
		assert.equal(toICalendar(moved, CALENDAR).state, "Present");
	});

	it("falls on the date of the series, also when the clock goes back", () => {
		const { icalData } = toICalendar(
			event({ originalStartTime: at("2026-10-25T02:30:00+01:00") }),
			CALENDAR,
		);

		assert.match(
			icalData,
			/RECURRENCE-ID;TZID=Europe\/Amsterdam:20261025T023000/,
		);
	});

	it("can be cancelled, with no more than its ids", () => {
		for (const [originalStartTime, slot] of [
			[
				at("2026-03-24T10:00:00+01:00"),
				"RECURRENCE-ID;TZID=Europe/Amsterdam:20260324T100000",
			],
			[{ date: "2026-03-24" }, "RECURRENCE-ID;VALUE=DATE:20260324"],
		] as const) {
			const cancelled = {
				kind: "calendar#event",
				etag: '"3541234567890000"',
				id: "4f2k9r1m7c3q8v5t0a6h2j9d1s_20260324T090000Z",
				status: "cancelled",
				recurringEventId: "4f2k9r1m7c3q8v5t0a6h2j9d1s",
				originalStartTime,
			};

			assert.ok(roundTrip(cancelled).includes(slot));
			assert.equal(toICalendar(cancelled, CALENDAR).state, "Cancelled");
		}
	});

	it("is an event of its own when somebody else's series didn't come along", async () => {
		const invited = {
			...moved,
			organizer: { email: "tomas@example.org", displayName: "Tomas" },
		};
		const icalData = roundTrip(invited, { withoutSeries: true });

		assert.deepEqual(await shown(icalData), ["2026-03-18T13:00:00Z"]);
		assert.equal(
			organizerOf((await parsed(icalData)).master),
			"tomas@example.org",
		);
	});
});

describe("the people of an event", () => {
	const guests = [
		{
			email: "tomas@example.org",
			displayName: 'Tomas "T", CORP\\nina',
			organizer: true,
			responseStatus: "accepted",
		},
		{ email: CALENDAR, self: true, responseStatus: "needsAction" },
		{
			email: "Grace@Example.net",
			displayName: "Grace",
			optional: true,
			responseStatus: "tentative",
			comment: "Late; 10 min, sorry",
			additionalGuests: 2,
		},
		{
			email: "c_18room4@resource.calendar.google.com",
			displayName: "Room 4",
			resource: true,
			responseStatus: "declined",
		},
		{ id: "1234", displayName: "No address" },
	];

	it("keep their answers and everything else Google says of them", async () => {
		const icalData = roundTrip(
			event({
				organizer: { email: "tomas@example.org", displayName: "Tomas" },
				attendees: guests,
			}),
		);

		assert.deepEqual(
			attendeesOf((await parsed(icalData)).master).map(
				({ email, role, status }) => [email, role, status],
			),
			[
				["tomas@example.org", "Organizer", "Accepted"],
				["ada@example.com", "Guest", "NeedsAction"],
				["grace@example.net", "Guest", "Tentative"],
				["c_18room4@resource.calendar.google.com", "Guest", "Declined"],
			],
		);
	});

	it("still belong to the calendar when Google knows the person by an older address", async () => {
		const icalData = roundTrip(
			event({
				organizer: { email: "ada.old@example.org", self: true },
				attendees: [
					{
						email: "ada.old@example.org",
						organizer: true,
						self: true,
						responseStatus: "accepted",
					},
					{ email: "grace@example.net", responseStatus: "needsAction" },
				],
			}),
		);

		const { master } = await parsed(icalData);
		assert.equal(organizerOf(master), CALENDAR);
		assert.deepEqual(
			attendeesOf(master).map(({ email }) => email),
			[CALENDAR, "grace@example.net"],
		);
	});

	it("belong to somebody else when the organizer has no address", async () => {
		const icalData = roundTrip(event({ organizer: { displayName: "Tomas" } }));

		assert.notEqual(organizerOf((await parsed(icalData)).master), "");
	});

	it("take a new answer", () => {
		const { icalData } = toICalendar(event({ attendees: guests }), CALENDAR);
		const answered = icalData.replace("NEEDS-ACTION", "ACCEPTED");

		assert.deepEqual(fromICalendar(answered).attendees?.[1], {
			email: CALENDAR,
			self: true,
			responseStatus: "accepted",
		});
	});
});

describe("the meeting link", () => {
	it("comes along with everything Google knows of the meeting", () => {
		const icalData = unfolded(
			roundTrip(
				event({
					hangoutLink: "https://meet.google.com/abc-defg-hij",
					conferenceData: {
						conferenceId: "abc-defg-hij",
						conferenceSolution: {
							key: { type: "hangoutsMeet" },
							name: "Google Meet",
						},
						entryPoints: [
							{
								entryPointType: "video",
								uri: "https://meet.google.com/abc-defg-hij",
								label: "meet.google.com/abc-defg-hij",
							},
							{
								entryPointType: "phone",
								uri: "tel:+31-20-555-0100",
								label: "+31 20 555 0100",
								pin: "123456789",
							},
							{
								entryPointType: "more",
								uri: "https://tel.meet/abc-defg-hij?pin=123",
							},
						],
						signature: "AAbbCC==",
					},
				}),
			),
		);

		assert.match(
			icalData,
			/CONFERENCE;FEATURE=VIDEO;LABEL=[^:]+;VALUE=URI:https:\/\/meet\.google\.com\/abc-defg-hij\r\n/,
		);
		assert.match(icalData, /CONFERENCE;FEATURE=PHONE;[^:]*:tel:/);
	});

	it("is there when Google gives nothing but the link", () => {
		const icalData = unfolded(
			roundTrip(event({ hangoutLink: "https://meet.google.com/abc-defg-hij" })),
		);

		assert.match(
			icalData,
			/CONFERENCE;FEATURE=VIDEO;VALUE=URI:https:\/\/meet\.google\.com\/abc-defg-hij\r\n/,
		);
	});
});

it("reads one part at a time", () => {
	const { icalData } = toICalendar(event(), CALENDAR);
	const [vevent = ""] = /BEGIN:VEVENT.*END:VEVENT/s.exec(icalData) ?? [];

	assert.throws(
		() => fromICalendar(icalData.replace(vevent, `${vevent}\r\n${vevent}`)),
		/one VEVENT, and this has 2/,
	);
});
