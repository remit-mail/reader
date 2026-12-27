import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
	acceptCalendarSuggestion,
	recordCalendarSuggestion,
} from "@remit/calendar-service";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import type {
	APIGatewayProxyEvent,
	APIGatewayProxyResult,
	Context as LambdaContext,
} from "aws-lambda";
import type { Context } from "openapi-backend";
import { lambdaHandler } from "../api-fixture.js";
import { testApiConfig } from "../config/test-config.js";
import type { RemitClient } from "../service/data-client.js";
import type { HandlerContext } from "../types.js";
import { CalendarOperations } from "./calendar.js";
import {
	CalendarEventDetailOperations,
	CalendarEventOperations,
	CalendarFreeBusyOperations,
} from "./calendar-event.js";
import { createCalendarSqliteClient } from "./calendar-sqlite-fixture.js";

/**
 * The event, free/busy and window wrappers driven the way an HTTP request
 * drives them — through the registered client — against the SQLite store the
 * self-host build ships (issue #1033).
 */

const listCalendars = CalendarOperations.CalendarOperations_listCalendars;
const createCalendar = CalendarOperations.CalendarOperations_createCalendar;
const listEvents =
	CalendarEventOperations.CalendarEventOperations_listCalendarEvents;
const createEvent =
	CalendarEventOperations.CalendarEventOperations_createCalendarEvent;
const getEvent =
	CalendarEventDetailOperations.CalendarEventDetailOperations_getCalendarEvent;
const updateEvent =
	CalendarEventDetailOperations.CalendarEventDetailOperations_updateCalendarEvent;
const deleteEvent =
	CalendarEventDetailOperations.CalendarEventDetailOperations_deleteCalendarEvent;
const listFreeBusy =
	CalendarFreeBusyOperations.CalendarFreeBusyOperations_listCalendarFreeBusy;

interface Instance {
	calendarId: string;
	calendarObjectId: string;
	recurrenceId: string;
	summary: string;
	start: string;
	end: string;
}

interface Span {
	start: string;
	end: string;
}

const WINDOW = { from: "2026-09-01T00:00:00Z", to: "2026-10-31T00:00:00Z" };

let client: RemitClient;
let cleanup: () => void;
let minted = 0;

const contextOf = (request: {
	params?: Record<string, string>;
	query?: Record<string, unknown>;
	headers?: Record<string, string>;
	requestBody?: unknown;
}): Context => ({ request }) as unknown as Context;

type LambdaEvent = APIGatewayProxyEvent;

const callerOf = (sub: string): HandlerContext<"smtp" | "calendar"> => ({
	client,
	config: testApiConfig(),
	identity: {
		kind: "user",
		accountConfigId: deriveAccountConfigId(sub),
		sub,
		email: `${sub}@example.com`,
	},
});

/** A caller nobody else in this file shares a calendar with. */
const anAccount = (): {
	sub: string;
	caller: HandlerContext<"smtp" | "calendar">;
} => {
	minted += 1;
	const sub = `calendar-event-sub-${minted}`;
	return { sub, caller: callerOf(sub) };
};

const defaultCalendarId = async (
	caller: HandlerContext<"smtp" | "calendar">,
): Promise<string> => {
	const listed = (await listEvents(
		contextOf({ query: WINDOW }),
		caller,
	)) as unknown as { items: Instance[] };
	assert.ok(Array.isArray(listed.items));
	const [collection] = await client.calendarCollection.listByAccountConfig(
		caller.identity.accountConfigId,
	);
	assert.ok(collection);
	return collection.calendarId;
};

const seedEvent = async (
	caller: HandlerContext<"smtp" | "calendar">,
	input: Record<string, unknown>,
): Promise<{ calendarObjectId: string; etag: string; icalData: string }> => {
	const created = await createEvent(contextOf({ requestBody: input }), caller);
	assert.equal(
		created.statusCode,
		undefined,
		`create was refused: ${JSON.stringify(created)}`,
	);
	return created as unknown as {
		calendarObjectId: string;
		etag: string;
		icalData: string;
	};
};

before(async () => {
	({ client, cleanup } = await createCalendarSqliteClient());
});

after(() => {
	cleanup();
});

describe("an unauthenticated calendar request", () => {
	const routes = [
		{ httpMethod: "GET", path: "/calendars", query: null, body: undefined },
		{
			httpMethod: "GET",
			path: "/calendar-events",
			query: WINDOW,
			body: undefined,
		},
		{
			httpMethod: "POST",
			path: "/calendar-events",
			query: null,
			body: {
				calendarId: "0".repeat(25),
				summary: "Standup",
				start: "2026-09-01T09:00:00Z",
				end: "2026-09-01T09:15:00Z",
			},
		},
		{
			httpMethod: "GET",
			path: "/calendar-free-busy",
			query: WINDOW,
			body: undefined,
		},
		{
			httpMethod: "GET",
			path: "/calendar-suggestions",
			query: { state: "Pending" },
			body: undefined,
		},
	];
	const selfHost = lambdaHandler(
		async () => client,
		testApiConfig({
			auth: {
				mode: "BetterAuthJwt",
				signIn: "Enabled",
				selfSignUp: "Enabled",
				contentSigningSecret: "s".repeat(32),
			},
		}),
	);

	for (const route of routes) {
		it(`is answered 401 before ${route.httpMethod} ${route.path} runs`, async () => {
			const refusal = await selfHost(
				{
					httpMethod: route.httpMethod,
					path: route.path,
					queryStringParameters: route.query,
					headers: { "content-type": "application/json" },
					body: route.body === undefined ? null : JSON.stringify(route.body),
					requestContext: {},
				} as unknown as LambdaEvent,
				{ awsRequestId: "calendar-event-anonymous" } as LambdaContext,
			);

			assert.equal(refusal.statusCode, 401, refusal.body);
		});
	}

	it("never serves a calendar to a request carrying no claims", async () => {
		// A listing reached with no identity is refused before the handler runs,
		// rather than falling back to somebody's account.
		const handleApiEvent = lambdaHandler(async () => client, testApiConfig());
		const event = {
			httpMethod: "GET",
			path: "/calendar-events",
			queryStringParameters: WINDOW,
			headers: {},
			body: null,
			requestContext: {},
		} as unknown as LambdaEvent;

		const response: APIGatewayProxyResult = await handleApiEvent(event, {
			awsRequestId: "calendar-event-test",
		} as LambdaContext);

		assert.equal(response.statusCode, 401);
	});
});

describe("GET /calendar-events", () => {
	it("covers every collection the caller holds when it names none", async () => {
		const { caller } = anAccount();
		const defaultId = await defaultCalendarId(caller);
		const work = (await createCalendar(
			contextOf({ requestBody: { urlSegment: "work", displayName: "Work" } }),
			caller,
		)) as unknown as { calendarId: string };
		await seedEvent(caller, {
			calendarId: defaultId,
			summary: "Dentist",
			start: "2026-09-07T09:00:00Z",
			end: "2026-09-07T10:00:00Z",
		});
		await seedEvent(caller, {
			calendarId: work.calendarId,
			summary: "Stand-up",
			start: "2026-09-08T09:00:00Z",
			end: "2026-09-08T09:15:00Z",
		});

		const listed = (await listEvents(
			contextOf({ query: WINDOW }),
			caller,
		)) as unknown as { items: Instance[] };

		assert.deepEqual(
			listed.items.map((instance) => instance.summary),
			["Dentist", "Stand-up"],
		);
	});

	it("covers only the subset it names", async () => {
		const { caller } = anAccount();
		const defaultId = await defaultCalendarId(caller);
		const work = (await createCalendar(
			contextOf({ requestBody: { urlSegment: "work", displayName: "Work" } }),
			caller,
		)) as unknown as { calendarId: string };
		await seedEvent(caller, {
			calendarId: defaultId,
			summary: "Dentist",
			start: "2026-09-07T09:00:00Z",
			end: "2026-09-07T10:00:00Z",
		});
		await seedEvent(caller, {
			calendarId: work.calendarId,
			summary: "Stand-up",
			start: "2026-09-08T09:00:00Z",
			end: "2026-09-08T09:15:00Z",
		});

		const listed = (await listEvents(
			contextOf({ query: { ...WINDOW, calendarId: [work.calendarId] } }),
			caller,
		)) as unknown as { items: Instance[] };

		assert.deepEqual(
			listed.items.map((instance) => instance.summary),
			["Stand-up"],
		);
	});

	it("answers not-found for a collection on another account rather than an empty day", async () => {
		// An empty list here would read as "you have nothing on", which is the one
		// answer a clash check must never get wrong.
		const stranger = anAccount();
		const strangersCalendarId = await defaultCalendarId(stranger.caller);
		const { caller } = anAccount();

		const listed = await listEvents(
			contextOf({ query: { ...WINDOW, calendarId: [strangersCalendarId] } }),
			caller,
		);

		assert.equal(listed.statusCode, 404);
		assert.equal((listed.body as { code: string }).code, "not_found");
	});

	it("refuses a window that runs backwards or covers more than a year", async () => {
		const { caller } = anAccount();

		const backwards = await listEvents(
			contextOf({
				query: { from: "2026-09-08T00:00:00Z", to: "2026-09-07T00:00:00Z" },
			}),
			caller,
		);
		const tooWide = await listEvents(
			contextOf({
				query: { from: "2026-01-01T00:00:00Z", to: "2027-06-01T00:00:00Z" },
			}),
			caller,
		);

		assert.equal(backwards.statusCode, 400);
		assert.equal((backwards.body as { code: string }).code, "invalid_window");
		assert.equal(tooWide.statusCode, 400);
	});
});

describe("GET /calendar-events?calendarObjectId", () => {
	it("lists the occurrences of that one resource, across the caller's calendars", async () => {
		const { caller } = anAccount();
		const defaultId = await defaultCalendarId(caller);
		const work = (await createCalendar(
			contextOf({ requestBody: { urlSegment: "work", displayName: "Work" } }),
			caller,
		)) as unknown as { calendarId: string };
		const series = await seedEvent(caller, {
			calendarId: work.calendarId,
			summary: "Stand-up",
			start: "2026-09-07T09:00:00Z",
			end: "2026-09-07T09:15:00Z",
			recurrenceRule: "FREQ=WEEKLY;COUNT=3",
		});
		await seedEvent(caller, {
			calendarId: defaultId,
			summary: "Dentist",
			start: "2026-09-08T09:00:00Z",
			end: "2026-09-08T10:00:00Z",
		});

		const listed = (await listEvents(
			contextOf({
				query: { ...WINDOW, calendarObjectId: series.calendarObjectId },
			}),
			caller,
		)) as unknown as { items: Instance[] };

		assert.deepEqual(
			listed.items.map((instance) => [
				instance.calendarId,
				instance.start.slice(0, 10),
			]),
			[
				[work.calendarId, "2026-09-07"],
				[work.calendarId, "2026-09-14"],
				[work.calendarId, "2026-09-21"],
			],
		);
	});

	it("lists nothing for a resource on another account", async () => {
		const stranger = anAccount();
		const theirs = await seedEvent(stranger.caller, {
			calendarId: await defaultCalendarId(stranger.caller),
			summary: "Private",
			start: "2026-09-07T09:00:00Z",
			end: "2026-09-07T10:00:00Z",
		});
		const { caller } = anAccount();

		const listed = (await listEvents(
			contextOf({
				query: { ...WINDOW, calendarObjectId: theirs.calendarObjectId },
			}),
			caller,
		)) as unknown as { items: Instance[] };

		assert.deepEqual(listed.items, []);
	});
});

describe("GET /calendar-events/{calendarObjectId} without a calendar", () => {
	it("finds the resource among the caller's calendars", async () => {
		const { caller } = anAccount();
		await defaultCalendarId(caller);
		const work = (await createCalendar(
			contextOf({ requestBody: { urlSegment: "work", displayName: "Work" } }),
			caller,
		)) as unknown as { calendarId: string };
		const seeded = await seedEvent(caller, {
			calendarId: work.calendarId,
			summary: "Stand-up",
			start: "2026-09-07T09:00:00Z",
			end: "2026-09-07T09:15:00Z",
		});

		const found = (await getEvent(
			contextOf({
				params: { calendarObjectId: seeded.calendarObjectId },
				query: {},
			}),
			caller,
		)) as unknown as { calendarId: string; dtStart: string };

		assert.equal(found.calendarId, work.calendarId);
		assert.match(found.dtStart, /^2026-09-07/);
	});

	it("answers not-found for a resource on another account", async () => {
		const stranger = anAccount();
		const theirs = await seedEvent(stranger.caller, {
			calendarId: await defaultCalendarId(stranger.caller),
			summary: "Private",
			start: "2026-09-07T09:00:00Z",
			end: "2026-09-07T10:00:00Z",
		});
		const { caller } = anAccount();

		const found = await getEvent(
			contextOf({
				params: { calendarObjectId: theirs.calendarObjectId },
				query: {},
			}),
			caller,
		);

		assert.equal(found.statusCode, 404);
	});
});

describe("POST /calendar-events", () => {
	it("refuses an id for the event that is no lower-case UUID without hyphens", async () => {
		const { caller } = anAccount();
		const calendarId = await defaultCalendarId(caller);
		const handleApiEvent = lambdaHandler(
			async () => client,
			testApiConfig(),
			caller.identity,
		);
		const create = (eventId: string) =>
			handleApiEvent(
				{
					httpMethod: "POST",
					path: "/calendar-events",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						calendarId,
						eventId,
						summary: "Lunch",
						start: "2026-09-07T12:00:00Z",
						end: "2026-09-07T13:00:00Z",
					}),
					requestContext: {},
				} as unknown as LambdaEvent,
				{ awsRequestId: "calendar-event-id" } as LambdaContext,
			);

		for (const eventId of [
			"",
			"0123456789abcdef",
			"0123456789ABCDEF0123456789ABCDEF",
			"01234567-89ab-cdef-0123-456789abcdef",
		]) {
			const refused = await create(eventId);
			assert.equal(refused.statusCode, 400, refused.body);
		}
		const made = await create("0123456789abcdef0123456789abcdef");
		assert.equal(made.statusCode, 200, made.body);
	});

	it("refuses a recurrence rule it cannot read and writes nothing", async () => {
		const { caller } = anAccount();
		const calendarId = await defaultCalendarId(caller);

		const created = await createEvent(
			contextOf({
				requestBody: {
					calendarId,
					summary: "Every other Tuesday",
					start: "2026-09-07T09:00:00Z",
					end: "2026-09-07T10:00:00Z",
					recurrenceRule: "every other tuesday",
				},
			}),
			caller,
		);

		assert.equal(created.statusCode, 400);
		assert.equal(
			(created.body as { code: string }).code,
			"invalid_recurrence_rule",
		);
		assert.deepEqual(
			await client.calendarObject.listByCalendar(calendarId),
			[],
			"the refused create left the calendar empty",
		);
	});

	it("refuses a time zone this server cannot resolve", async () => {
		// A Windows zone name is what a client that has not normalised its input
		// sends. Storing it would draw the event hours from where it belongs.
		const { caller } = anAccount();
		const calendarId = await defaultCalendarId(caller);

		const created = await createEvent(
			contextOf({
				requestBody: {
					calendarId,
					summary: "Review",
					start: "2026-09-07T09:00:00+02:00",
					end: "2026-09-07T10:00:00+02:00",
					timeZone: "Pacific Standard Time",
				},
			}),
			caller,
		);

		assert.equal(created.statusCode, 400);
		assert.equal((created.body as { code: string }).code, "unknown_time_zone");
		assert.deepEqual(
			await client.calendarObject.listByCalendar(calendarId),
			[],
		);
	});
});

describe("PATCH /calendar-events/{calendarObjectId}?scope=This", () => {
	it("writes a RECURRENCE-ID override and leaves the rest of the series alone", async () => {
		const { caller } = anAccount();
		const calendarId = await defaultCalendarId(caller);
		const created = await seedEvent(caller, {
			calendarId,
			summary: "Stand-up",
			start: "2026-09-07T09:00:00Z",
			end: "2026-09-07T09:15:00Z",
			recurrenceRule: "FREQ=WEEKLY;COUNT=5",
		});

		const updated = await updateEvent(
			contextOf({
				params: { calendarObjectId: created.calendarObjectId },
				query: {
					calendarId,
					scope: "This",
					recurrenceId: "2026-09-21T09:00:00Z",
				},
				requestBody: { summary: "Stand-up (in the big room)" },
			}),
			caller,
		);

		assert.equal(
			updated.statusCode,
			undefined,
			`the scoped update was refused: ${JSON.stringify(updated)}`,
		);
		assert.match(
			String(updated.icalData),
			/RECURRENCE-ID[^\r\n]*:20260921T090000Z/,
			"the resource carries an override for the occurrence that was edited",
		);

		const listed = (await listEvents(
			contextOf({ query: WINDOW }),
			caller,
		)) as unknown as { items: Instance[] };
		const renamed = listed.items.filter(
			(instance) => instance.summary === "Stand-up (in the big room)",
		);
		assert.equal(listed.items.length, 5, "the series still has five drawings");
		assert.deepEqual(
			renamed.map((instance) => instance.start),
			["2026-09-21T09:00:00+00:00"],
			"exactly the named occurrence took the new name",
		);
	});
});

describe("DELETE /calendar-events/{calendarObjectId}", () => {
	it("refuses a delete built on an etag the resource no longer carries", async () => {
		const { caller } = anAccount();
		const calendarId = await defaultCalendarId(caller);
		const created = await seedEvent(caller, {
			calendarId,
			summary: "Stand-up",
			start: "2026-09-07T09:00:00Z",
			end: "2026-09-07T09:15:00Z",
		});
		await updateEvent(
			contextOf({
				params: { calendarObjectId: created.calendarObjectId },
				query: { calendarId },
				requestBody: { summary: "Stand-up (renamed)" },
			}),
			caller,
		);

		const removed = await deleteEvent(
			contextOf({
				params: { calendarObjectId: created.calendarObjectId },
				query: { calendarId },
				headers: { "If-Match": `"${created.etag}"` },
			}),
			caller,
		);

		assert.equal(removed.statusCode, 412);
		assert.equal(
			(removed.body as { code: string }).code,
			"precondition_failed",
		);
		const survivor = await client.calendarObject.find(
			calendarId,
			created.calendarObjectId,
		);
		assert.equal(
			survivor?.summary,
			"Stand-up (renamed)",
			"the refused delete left the other writer's version in place",
		);
	});

	it("lets the delete through once the caller has read the current etag", async () => {
		const { caller } = anAccount();
		const calendarId = await defaultCalendarId(caller);
		const created = await seedEvent(caller, {
			calendarId,
			summary: "Stand-up",
			start: "2026-09-07T09:00:00Z",
			end: "2026-09-07T09:15:00Z",
		});

		const removed = await deleteEvent(
			contextOf({
				params: { calendarObjectId: created.calendarObjectId },
				query: { calendarId },
				headers: { "if-match": `W/"${created.etag}"` },
			}),
			caller,
		);

		assert.equal(removed.statusCode, 200);
		assert.deepEqual(removed.body, { sends: [] });
		assert.equal(
			await client.calendarObject.find(calendarId, created.calendarObjectId),
			null,
		);
	});
});

describe("GET /calendar-free-busy", () => {
	it("merges overlapping meetings across two collections into one busy stretch", async () => {
		const { caller } = anAccount();
		const defaultId = await defaultCalendarId(caller);
		const work = (await createCalendar(
			contextOf({ requestBody: { urlSegment: "work", displayName: "Work" } }),
			caller,
		)) as unknown as { calendarId: string };
		await seedEvent(caller, {
			calendarId: defaultId,
			summary: "Dentist",
			start: "2026-09-07T09:00:00Z",
			end: "2026-09-07T10:00:00Z",
		});
		await seedEvent(caller, {
			calendarId: work.calendarId,
			summary: "Review",
			start: "2026-09-07T09:30:00Z",
			end: "2026-09-07T11:00:00Z",
		});

		const busy = (await listFreeBusy(
			contextOf({ query: WINDOW }),
			caller,
		)) as unknown as { items: Span[] };

		assert.deepEqual(busy.items, [
			{ start: "2026-09-07T09:00:00+00:00", end: "2026-09-07T11:00:00+00:00" },
		]);
	});

	it("tells an accepted invitation from a meeting that overlaps it", async () => {
		const { caller } = anAccount();
		const { accountConfigId } = caller.identity;
		const calendarId = await defaultCalendarId(caller);
		const receive = async (sequence: number, room: string) => {
			const recorded = await recordCalendarSuggestion(
				client.calendarSuggestion,
				{
					accountConfigId,
					messageId: `msg-planning-${sequence}`,
					bodyPartId: "part-1",
					source: "IcalendarPart",
					timezone: "UTC",
					icalData: [
						"BEGIN:VCALENDAR",
						"VERSION:2.0",
						"METHOD:REQUEST",
						"BEGIN:VEVENT",
						"UID:planning@example.com",
						`SEQUENCE:${sequence}`,
						"DTSTART:20260907T090000Z",
						"DTEND:20260907T100000Z",
						"SUMMARY:Planning",
						`LOCATION:${room}`,
						"END:VEVENT",
						"END:VCALENDAR",
						"",
					].join("\r\n"),
				},
			);
			assert.ok(recorded.ok);
			return recorded.value.suggestion;
		};
		const accepted = await acceptCalendarSuggestion(client.calendarStore, {
			accountConfigId,
			calendarId,
			suggestion: await receive(0, "Room 1"),
			attendee: "user@example.com",
			answer: "Accepted",
		});
		assert.ok(accepted.ok);
		await seedEvent(caller, {
			calendarId,
			summary: "Dentist",
			start: "2026-09-07T09:30:00Z",
			end: "2026-09-07T11:00:00Z",
		});
		const newer = await receive(1, "Room 2");

		const busy = (await listFreeBusy(
			contextOf({ query: WINDOW }),
			caller,
		)) as unknown as {
			items: Span[];
			events: Array<Span & { icalUid: string }>;
		};

		assert.deepEqual(busy.items, [
			{ start: "2026-09-07T09:00:00+00:00", end: "2026-09-07T11:00:00+00:00" },
		]);
		assert.equal(busy.events.length, 2);
		assert.deepEqual(
			busy.events
				.filter(({ icalUid }) => icalUid !== newer.icalUid)
				.map(({ start, end }) => ({ start, end })),
			[
				{
					start: "2026-09-07T09:30:00+00:00",
					end: "2026-09-07T11:00:00+00:00",
				},
			],
		);
	});

	it("renders every span with an explicit +00:00 offset", async () => {
		// A busy span is an interval on the clock, not a civil date, so it never
		// carries a calendar's local zone — a caller renders it in whichever zone
		// it is drawing.
		const { caller } = anAccount();
		const calendarId = await defaultCalendarId(caller);
		await client.calendarCollection.update(
			caller.identity.accountConfigId,
			calendarId,
			{ timezone: "America/New_York" },
		);
		await seedEvent(caller, {
			calendarId,
			summary: "Dentist",
			start: "2026-09-07T09:00:00Z",
			end: "2026-09-07T10:00:00Z",
		});

		const busy = (await listFreeBusy(
			contextOf({ query: WINDOW }),
			caller,
		)) as unknown as { items: Span[] };

		assert.deepEqual(busy.items, [
			{ start: "2026-09-07T09:00:00+00:00", end: "2026-09-07T10:00:00+00:00" },
		]);
	});

	it("leaves out an event that was never busy time", async () => {
		const { caller } = anAccount();
		const calendarId = await defaultCalendarId(caller);
		await seedEvent(caller, {
			calendarId,
			summary: "Focus block",
			start: "2026-09-07T09:00:00Z",
			end: "2026-09-07T10:00:00Z",
			transparency: "Transparent",
		});
		await seedEvent(caller, {
			calendarId,
			summary: "Cancelled review",
			start: "2026-09-07T11:00:00Z",
			end: "2026-09-07T12:00:00Z",
			status: "Cancelled",
		});

		const busy = (await listFreeBusy(
			contextOf({ query: WINDOW }),
			caller,
		)) as unknown as { items: Span[] };

		assert.deepEqual(busy.items, []);
	});

	it("refuses the same windows the event listing refuses", async () => {
		const { caller } = anAccount();

		const missing = await listFreeBusy(
			contextOf({ query: { from: "2026-09-07T00:00:00Z" } }),
			caller,
		);
		const tooWide = await listFreeBusy(
			contextOf({
				query: { from: "2026-01-01T00:00:00Z", to: "2027-06-01T00:00:00Z" },
			}),
			caller,
		);

		assert.equal(missing.statusCode, 400);
		assert.equal((missing.body as { code: string }).code, "invalid_window");
		assert.equal(tooWide.statusCode, 400);
		assert.equal((tooWide.body as { code: string }).code, "invalid_window");
	});
});

describe("GET /calendars", () => {
	it("provisions the account's default collection on a first read", async () => {
		const { caller } = anAccount();

		const listed = (await listCalendars(contextOf({}), caller)) as unknown as {
			items: Array<{ urlSegment: string; source: string }>;
		};

		assert.deepEqual(
			listed.items.map((item) => item.urlSegment),
			["default", "tasks"],
		);
		assert.equal(listed.items[0]?.source, "Default");
	});
});
