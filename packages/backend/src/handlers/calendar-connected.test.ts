import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import type { OpenCalendarChange } from "@remit/api-openapi-types";
import {
	deleteCalendarObjectWrite,
	prepareCalendarObject,
} from "@remit/calendar-service";
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	ConnectCalendarWrite,
	PutCalendarChangeInput,
} from "@remit/data-ports";
import type { PushCalendarChangeEvent } from "@remit/data-ports/calendar-events";
import { base36uuid, deriveAccountConfigId } from "@remit/data-ports/id";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	AccountAuthType,
	AccountService,
	ConnectionState,
} from "@remit/domain-enums";
import type { Context } from "openapi-backend";
import { testApiConfig } from "../config/test-config.js";
import { handleError } from "../error.js";
import type { RemitClient } from "../service/data-client.js";
import type { HandlerContext } from "../types.js";
import { AccountDetailOperations } from "./account.js";
import { AccountSignInOperations } from "./account-oauth.js";
import { CalendarDetailOperations } from "./calendar.js";
import { CalendarChangeOperations } from "./calendar-change.js";
import {
	CalendarEventDetailOperations,
	CalendarEventOperations,
	CalendarFreeBusyOperations,
} from "./calendar-event.js";
import { createCalendarSqliteClient } from "./calendar-sqlite-fixture.js";
import { MeOperations } from "./me.js";

/**
 * What a person does to an event in a connected calendar, over the real store:
 * the event and its change are saved together, and one job is queued.
 */

const OWN = "team-calendar@example.com";
const GUEST = "guest@example.org";
const ELSEWHERE = "somebody@example.org";
const WINDOW = { from: "2026-09-01T00:00:00Z", to: "2026-09-08T00:00:00Z" };
const DAY_1 = "2026-09-01T09:00:00Z";
const DAY_2 = "2026-09-02T09:00:00Z";
const DAY_3 = "2026-09-03T09:00:00Z";

type Caller = HandlerContext<"smtp" | "calendar">;
type Answer = Record<string, unknown> & {
	statusCode?: number;
	body?: { code: string };
};

let client: RemitClient;
let cleanup: () => void;
let caller: Caller;
let accountId: string;
let calendar: CalendarCollectionItem;
let jobs: PushCalendarChangeEvent[];
let mails: number;
let beforeSend: () => Promise<void>;

before(async () => {
	({ client, cleanup } = await createCalendarSqliteClient());
});

after(() => cleanup());

const connect = async (
	settings: Partial<ConnectCalendarWrite["calendar"]> = {},
): Promise<CalendarCollectionItem> => {
	const remoteCalendarId = settings.remoteCalendarId ?? OWN;
	const { accountConfigId } = caller.identity;
	await client.calendarStore.commit([
		{
			kind: "ConnectCalendar",
			calendar: {
				accountConfigId,
				accountId,
				remoteCalendarId,
				remoteAddress: remoteCalendarId,
				displayName: "Team",
				color: "Cal2",
				timezone: "Europe/Amsterdam",
				readOnly: false,
				subscriptionEnabled: true,
				...settings,
			},
		},
	]);
	const held =
		await client.calendarCollection.listByAccountConfig(accountConfigId);
	const found = held.find((one) => one.remoteCalendarId === remoteCalendarId);
	assert.ok(found);
	return found;
};

beforeEach(async () => {
	jobs = [];
	mails = 0;
	beforeSend = async () => {};
	const sub = base36uuid();
	const accountConfigId = deriveAccountConfigId(sub);
	await client.accountConfig.create({ accountConfigId, userId: sub });
	({ accountId } = await client.account.create({
		accountConfigId,
		username: "reader@example.com",
		email: "reader@example.com",
		authType: AccountAuthType.Oauth,
		syncedServices: [AccountService.Mail, AccountService.Calendar],
		imapHost: "imap.example.com",
		imapPort: 993,
		imapTls: true,
		imapStartTls: false,
		isActive: true,
		connectionState: ConnectionState.Authenticated,
	}));
	caller = {
		client: {
			...client,
			outboxQueue: {
				...client.outboxQueue,
				storeScheduled: async () => {
					mails += 1;
					throw new Error("remit mails nobody about a connected calendar");
				},
			} as unknown as RemitClient["outboxQueue"],
			queues: {
				...client.queues,
				calendar: {
					send: async ({ body }) => {
						await beforeSend();
						assert.equal(body.type, "PUSH_CALENDAR_CHANGE");
						jobs.push(body as PushCalendarChangeEvent);
					},
				},
			},
		},
		config: testApiConfig(),
		identity: { kind: "user", accountConfigId, sub, email: "r@example.com" },
	};
	calendar = await connect();
});

afterEach(() => assert.equal(mails, 0));

const contextOf = (request: Record<string, unknown>): Context =>
	({ request }) as unknown as Context;

const create = (input: Record<string, unknown>): Promise<Answer> =>
	CalendarEventOperations.CalendarEventOperations_createCalendarEvent(
		contextOf({
			requestBody: {
				calendarId: calendar.calendarId,
				summary: "Planning",
				start: DAY_1,
				end: "2026-09-01T10:00:00Z",
				...input,
			},
		}),
		caller,
	) as Promise<Answer>;

const onEvent =
	(
		operation:
			| "CalendarEventDetailOperations_getCalendarEvent"
			| "CalendarEventDetailOperations_updateCalendarEvent"
			| "CalendarEventDetailOperations_deleteCalendarEvent",
	) =>
	(
		object: CalendarObjectItem,
		requestBody: Record<string, unknown> = {},
		query: Record<string, string> = {},
		headers: Record<string, string> = {},
	): Promise<Answer> =>
		CalendarEventDetailOperations[operation](
			contextOf({
				params: { calendarObjectId: object.calendarObjectId },
				query: { calendarId: object.calendarId, ...query },
				headers,
				requestBody,
			}),
			caller,
		) as Promise<Answer>;

const read = onEvent("CalendarEventDetailOperations_getCalendarEvent");
const update = onEvent("CalendarEventDetailOperations_updateCalendarEvent");
const remove = onEvent("CalendarEventDetailOperations_deleteCalendarEvent");

const on = (recurrenceId: string, scope = "This") => ({ scope, recurrenceId });

const list = async (): Promise<Record<string, unknown>[]> => {
	const answer =
		(await CalendarEventOperations.CalendarEventOperations_listCalendarEvents(
			contextOf({ query: WINDOW }),
			caller,
		)) as Answer;
	return answer.items as Record<string, unknown>[];
};

const listed = async (): Promise<OpenCalendarChange[]> => {
	const answer =
		(await CalendarChangeOperations.CalendarChangeOperations_listOpenCalendarChanges(
			contextOf({}),
			caller,
		)) as { items: OpenCalendarChange[] };
	return answer.items;
};

const changeOf = (object: {
	calendarObjectId: string;
}): Promise<CalendarChangeItem | null> =>
	client.calendarStore.repos.calendarChange.find(
		caller.identity.accountConfigId,
		object.calendarObjectId,
	);

const openChange = async (object: {
	calendarObjectId: string;
}): Promise<CalendarChangeItem> => {
	const change = await changeOf(object);
	assert.ok(change);
	return change;
};

const storedIn = (
	collection: CalendarCollectionItem,
): Promise<CalendarObjectItem[]> =>
	client.calendarObject.listByCalendar(collection.calendarId);

const stored = async (object: {
	calendarObjectId: string;
}): Promise<CalendarObjectItem> => {
	const found = (await storedIn(calendar)).find(
		(one) => one.calendarObjectId === object.calendarObjectId,
	);
	assert.ok(found);
	return found;
};

/** An event as the provider had it, in the calendar without a change. */
const arrived = async (
	lines: string[] = [],
	collection = calendar,
	resourceName: string = base36uuid(),
): Promise<CalendarObjectItem> => {
	const write = await prepareCalendarObject(collection, {
		accountConfigId: collection.accountConfigId,
		calendarId: collection.calendarId,
		resourceName,
		icalData: [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Remit//Calendar Tests//EN",
			"BEGIN:VEVENT",
			`UID:${resourceName}@example.com`,
			"DTSTAMP:20260801T090000Z",
			"DTSTART:20260901T090000Z",
			"DTEND:20260901T100000Z",
			"SUMMARY:Planning",
			...lines,
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n"),
	});
	assert.ok(write.ok);
	await client.calendarStore.commit([
		{ kind: "RequireConnectedCalendar", calendar: collection },
		write.value,
	]);
	const found = (await storedIn(collection)).find(
		(object) => object.resourceName === resourceName,
	);
	assert.ok(found);
	return found;
};

/** The mark of a job that started to send the change. */
const ATTEMPT = { changeId: "change-1" };

const DAILY = "RRULE:FREQ=DAILY;COUNT=5";
const organizedBy = (email: string, ...guests: string[]) => [
	`ORGANIZER:mailto:${email}`,
	...guests.map(
		(guest) => `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${guest}`,
	),
];

/** Puts the change, and the event with it, where the sending job would leave them. */
const settleAs = async (
	object: CalendarObjectItem,
	patch: Partial<PutCalendarChangeInput>,
	event?: CalendarObjectItem | null,
): Promise<void> => {
	const { accountId: _account, ...change } = await openChange(object);
	const { accountConfigId } = change;
	const restored =
		event &&
		(await prepareCalendarObject(calendar, { ...event, accountConfigId }));
	await client.calendarStore.commit([
		{ kind: "RequireConnectedCalendar", calendar },
		...(restored?.ok ? [restored.value] : []),
		...(event === null
			? [deleteCalendarObjectWrite({ ...object, accountConfigId })]
			: []),
		{ kind: "PutChange", change: { ...change, ...patch } },
	]);
};

const assertQueued = async (object: {
	calendarObjectId: string;
}): Promise<void> => {
	const { changeId } = await openChange(object);
	const job = jobs.at(-1);
	assert.ok(job);
	assert.deepEqual(
		{
			accountId: job.accountId,
			accountConfigId: job.accountConfigId,
			calendarObjectId: job.calendarObjectId,
			changeId: job.changeId,
		},
		{
			accountId,
			accountConfigId: caller.identity.accountConfigId,
			calendarObjectId: object.calendarObjectId,
			changeId,
		},
	);
};

/**
 * Lands something else between what the next edit reads and what it saves, or
 * right before a later commit of it.
 */
const overtakeWith = (write: () => Promise<unknown>, commit = 1): void => {
	const { calendarStore } = client;
	let commits = 0;
	caller.client.calendarStore = {
		repos: calendarStore.repos,
		commit: async (writes) => {
			commits += 1;
			if (commits === commit) await write();
			return calendarStore.commit(writes);
		},
	};
};

/** Runs an edit that has to be refused, and proves that it left no trace. */
const assertRefused = async (
	edit: () => Promise<Answer>,
	statusCode: number,
	code: string,
	collection = calendar,
): Promise<void> => {
	const { accountConfigId } = caller.identity;
	const state = async () => ({
		objects: await storedIn(collection),
		changes:
			await client.calendarStore.repos.calendarChange.list(accountConfigId),
		jobs: jobs.length,
	});
	const earlier = await state();
	const answer = await edit();
	assert.deepEqual(
		[answer.statusCode, answer.body?.code],
		[statusCode, code],
		JSON.stringify(answer),
	);
	assert.deepEqual(await state(), earlier);
};

const eventsIn = (icalData: string): number =>
	icalData.split("BEGIN:VEVENT").length - 1;

describe("a new event in a connected calendar", () => {
	it("is saved with its change, and the calendar invites the guests", async () => {
		const answer = await create({
			attendees: [{ email: GUEST, displayName: "" }],
		});
		const object = await stored(answer as unknown as CalendarObjectItem);
		const change = await openChange(object);

		// The letters that every provider takes in an id of an event.
		assert.match(object.resourceName, /^[0-9a-f]{32}$/);
		assert.match(object.icalData, new RegExp(`ORGANIZER[^\r]*:mailto:${OWN}`));
		assert.equal(change.baseIcalData, "");
		assert.equal(change.icalData, "");
		assert.deepEqual(
			[change.kind, change.state, change.recurrenceId],
			["Put", "Pending", ""],
		);
		assert.equal(jobs.length, 1);
		await assertQueued(object);
		assert.deepEqual(answer.sends, []);
		assert.match(object.icalData, /ATTENDEE/);
	});

	it("leaves nothing to send when it's deleted before the provider has it", async () => {
		const object = await stored(
			(await create({})) as unknown as CalendarObjectItem,
		);

		assert.equal((await remove(object)).statusCode, 200);

		assert.deepEqual(await storedIn(calendar), []);
		assert.equal(await changeOf(object), null);
		assert.equal(jobs.length, 1);
	});

	it("is deleted at the provider too once a write is on its way", async () => {
		const object = await stored(
			(await create({})) as unknown as CalendarObjectItem,
		);
		await settleAs(object, { attempt: ATTEMPT });

		await remove(object);

		const change = await openChange(object);
		assert.equal(change.kind, "Delete");
		assert.deepEqual(change.attempt, ATTEMPT);
		await assertQueued(object);
	});
});

describe("a new event that is saved again with its own id", () => {
	const eventId = "0123456789abcdef0123456789abcdef";
	const guests = { attendees: [{ email: GUEST, displayName: "" }] };
	const made = (input: Record<string, unknown> = {}): Promise<Answer> =>
		create({ eventId, ...input });

	it("goes into the open change, with the last text and a job of its own", async () => {
		const first = await made(guests);
		const second = await made({ summary: "Retro" });

		assert.equal(first.resourceName, eventId);
		assert.equal(second.calendarObjectId, first.calendarObjectId);
		assert.equal((await storedIn(calendar)).length, 1);
		const object = await stored(second as unknown as CalendarObjectItem);
		const change = await openChange(object);
		assert.deepEqual([change.baseIcalData, change.icalData], ["", ""]);
		assert.match(object.icalData, /SUMMARY:Retro/);
		assert.match(object.icalData, /ATTENDEE/);
		assert.equal(jobs.length, 2);
		await assertQueued(object);

		await made({ attendees: [] });
		assert.doesNotMatch((await stored(object)).icalData, /ATTENDEE/);
	});

	it("stays in its calendar when the second try is for another one", async () => {
		const other = await connect({ remoteCalendarId: "other@example.com" });
		const own = await client.calendarCollection.createExclusive({
			accountConfigId: caller.identity.accountConfigId,
			urlSegment: "work",
			displayName: "Work",
			source: "UserCreated",
		});
		assert.ok(own);
		await made();

		for (const { calendarId } of [other, own]) {
			const again = await made({ calendarId });
			assert.equal(again.calendarId, calendar.calendarId);
		}
		assert.deepEqual(
			[...(await storedIn(other)), ...(await storedIn(own))],
			[],
		);
	});

	it("is there once when two tries for two calendars run at once", async () => {
		const other = await connect({ remoteCalendarId: "other@example.com" });
		overtakeWith(async () => {
			const { calendarStore } = caller.client;
			caller.client.calendarStore = client.calendarStore;
			await made({ calendarId: other.calendarId, summary: "Retro" });
			caller.client.calendarStore = calendarStore;
		});

		const again = await made();

		assert.equal(again.calendarId, other.calendarId);
		assert.deepEqual(await storedIn(calendar), []);
		const [object, ...others] = await storedIn(other);
		assert.deepEqual([object?.summary, others], ["Planning", []]);
	});

	it("doesn't wait for one that was put back", async () => {
		const object = await stored(
			(await made()) as unknown as CalendarObjectItem,
		);
		await settleAs(object, { state: "PutBack", attempt: ATTEMPT }, null);

		const other = await connect({ remoteCalendarId: "other@example.com" });
		await made({ summary: "Demo", calendarId: other.calendarId });
		assert.equal((await storedIn(other))[0]?.summary, "Demo");
		await client.calendarStore.commit([
			{
				kind: "DeleteCollection",
				accountConfigId: other.accountConfigId,
				calendarId: other.calendarId,
			},
		]);

		await made({ summary: "Retro" });
		const change = await openChange(object);
		assert.equal((await stored(object)).summary, "Retro");
		assert.deepEqual([change.state, change.attempt], ["Pending", undefined]);
		await assertQueued(object);
	});
});

describe("a changed event in a connected calendar", () => {
	it("is saved with what the provider has", async () => {
		const object = await arrived();

		await update(object, { summary: "Retro" });

		const change = await openChange(object);
		assert.equal((await stored(object)).summary, "Retro");
		assert.match(change.baseIcalData, /SUMMARY:Planning/);
		assert.equal(change.icalData, object.icalData);
		await assertQueued(object);
	});

	it("takes a second edit into the open change", async () => {
		const object = await arrived();
		await update(object, { summary: "Retro" });
		await settleAs(object, { attempt: ATTEMPT });
		const first = await openChange(object);

		await update(object, { location: "Room 4" });

		const second = await openChange(object);
		assert.notEqual(second.changeId, first.changeId);
		assert.equal(second.baseIcalData, first.baseIcalData);
		assert.deepEqual(second.attempt, ATTEMPT);
		assert.equal(second.icalData, object.icalData);
		const now = await stored(object);
		assert.match(now.icalData, /SUMMARY:Retro/);
		assert.match(now.icalData, /LOCATION:Room 4/);
		assert.equal(jobs.length, 2);
		await assertQueued(object);
	});

	it("sends one date alone, with its own guests", async () => {
		const object = await arrived([DAILY]);

		await update(
			object,
			{ summary: "Retro", attendees: [{ email: GUEST, displayName: "" }] },
			on(DAY_2),
		);

		const change = await openChange(object);
		assert.equal(change.recurrenceId, DAY_2);
		assert.equal(eventsIn(change.baseIcalData), 1);
		assert.match(change.baseIcalData, /RECURRENCE-ID/);
		assert.doesNotMatch(change.baseIcalData, /RRULE/);
		assert.match(change.baseIcalData, /SUMMARY:Planning/);
		assert.equal(change.icalData, object.icalData);
		const { icalData } = await stored(object);
		assert.equal(eventsIn(icalData), 2);
		assert.match(icalData, /SUMMARY:Retro/);
		assert.equal(icalData.split("ATTENDEE").length - 1, 1);
	});

	it("changes the whole series on each date", async () => {
		const object = await arrived([DAILY]);

		await update(object, { summary: "Retro" });

		const shown = await list();
		assert.equal(shown.length, 5);
		assert.ok(shown.every(({ summary }) => summary === "Retro"));
		assert.equal((await openChange(object)).recurrenceId, "");
	});

	it("is decided again when it was overtaken", async () => {
		const object = await arrived();
		const write = await prepareCalendarObject(calendar, {
			...object,
			accountConfigId: calendar.accountConfigId,
			icalData: object.icalData.replace("Planning", "Moved there"),
		});
		assert.ok(write.ok);
		overtakeWith(() => client.calendarStore.commit([write.value]));

		await update(object, { location: "Room 4" });

		const change = await openChange(object);
		assert.match(change.baseIcalData, /SUMMARY:Moved there/);
		assert.match(change.icalData, /SUMMARY:Moved there/);
		assert.match((await stored(object)).icalData, /LOCATION:Room 4/);
		assert.equal(jobs.length, 1);
	});
});

describe("a deleted event in a connected calendar", () => {
	it("goes with a change that keeps what the provider had", async () => {
		const object = await arrived();

		await remove(object);

		assert.deepEqual(await storedIn(calendar), []);
		const change = await openChange(object);
		assert.equal(change.kind, "Delete");
		assert.equal(change.baseIcalData, object.icalData.trimEnd());
		assert.equal(change.icalData, object.icalData);
		await assertQueued(object);
	});

	it("leaves one date out of the series, with a change for that date alone", async () => {
		const object = await arrived([DAILY]);

		await remove(object, {}, on(DAY_2));

		const left = await stored(object);
		assert.match(left.icalData, /EXDATE/);
		assert.equal(left.sequence, object.sequence);
		const change = await openChange(object);
		assert.deepEqual([change.kind, change.recurrenceId], ["Delete", DAY_2]);
		assert.match(change.baseIcalData, /RECURRENCE-ID/);
		assert.equal(change.icalData, object.icalData);
		await assertQueued(object);
	});

	it("shortens the series when the later dates go", async () => {
		const object = await arrived([DAILY]);

		await remove(object, {}, on(DAY_3, "Following"));

		assert.equal((await list()).length, 2);
		const left = await stored(object);
		assert.equal(left.sequence, object.sequence);
		const change = await openChange(object);
		assert.deepEqual([change.kind, change.recurrenceId], ["Put", ""]);
		assert.notEqual(left.icalData, object.icalData);
		assert.equal(change.icalData, object.icalData);
	});
});

describe("an edit while another change is open", () => {
	it("waits when it's for another part of the event", async () => {
		const object = await arrived([DAILY]);
		await update(object, { summary: "Retro" }, on(DAY_2));

		for (const edit of [
			() => update(object, { summary: "Demo" }, on(DAY_3)),
			() => update(object, { summary: "Demo" }),
			() => remove(object, {}, on(DAY_3)),
		]) {
			await assertRefused(edit, 409, "change_open");
		}
	});

	it("doesn't wait for one that was put back, and starts from the event as it is", async () => {
		const object = await arrived([DAILY]);
		await update(object, { summary: "Retro" }, on(DAY_2));
		await settleAs(object, { state: "PutBack", attempt: ATTEMPT }, object);

		await update(object, { summary: "Demo" }, on(DAY_3));

		const change = await openChange(object);
		assert.deepEqual(
			[change.state, change.reason, change.attempt],
			["Pending", "", undefined],
		);
		assert.match(change.baseIcalData, /SUMMARY:Planning/);
		assert.match((await stored(object)).icalData, /SUMMARY:Demo/);
		await assertQueued(object);
	});

	it("doesn't wait when the whole event is deleted", async () => {
		const object = await arrived([DAILY]);
		await update(object, { summary: "Retro" }, on(DAY_2));

		await remove(object);

		const change = await openChange(object);
		assert.deepEqual([change.kind, change.recurrenceId], ["Delete", ""]);
		assert.match(change.baseIcalData, /RRULE/);
		await assertQueued(object);
	});
});

describe("an event that somebody else organizes", () => {
	const invited = (collection = calendar) =>
		arrived(
			[DAILY, ...organizedBy(ELSEWHERE, collection.remoteCalendarId, GUEST)],
			collection,
		);

	it("takes the answer of the calendar, and mails nobody", async () => {
		const object = await invited();

		const answer = await update(object, { answer: "Accepted" });

		assert.equal(answer.participation, "Accepted");
		const own = (await stored(object)).icalData
			.replaceAll("\r\n ", "")
			.split("\r\n")
			.filter((line) => line.startsWith("ATTENDEE"));
		assert.equal(own.length, 2);
		assert.match(own.find((line) => line.includes(OWN)) ?? "", /ACCEPTED/);
		assert.match(
			own.find((line) => line.includes(GUEST)) ?? "",
			/NEEDS-ACTION/,
		);
		await assertQueued(object);
	});

	it("takes the answer for one date", async () => {
		const object = await invited();

		await update(object, { answer: "Declined" }, on(DAY_2));

		const change = await openChange(object);
		assert.equal(change.recurrenceId, DAY_2);
		assert.match((await stored(object)).icalData, /DECLINED/);
		assert.doesNotMatch(change.baseIcalData, /DECLINED/);
	});

	it("can be deleted, also for one date", async () => {
		for (const [query, recurrenceId] of [
			[{}, ""],
			[on(DAY_2), DAY_2],
		] as const) {
			const object = await invited();

			await remove(object, {}, query);

			const change = await openChange(object);
			assert.deepEqual(
				[change.kind, change.recurrenceId],
				["Delete", recurrenceId],
			);
		}
	});

	it("refuses every other edit and saves nothing, also in a shared calendar", async () => {
		const shared = await connect({
			remoteCalendarId: "shared-calendar@example.com",
		});
		for (const collection of [calendar, shared]) {
			const object = await invited(collection);
			for (const edit of [
				() => update(object, { summary: "Retro" }),
				() => update(object, { summary: "Retro" }, on(DAY_2)),
				() => update(object, { attendees: [] }),
				() => update(object, { location: "Room 4", answer: "Accepted" }),
				() => remove(object, {}, on(DAY_3, "Following")),
			]) {
				await assertRefused(edit, 400, "not_organizer", collection);
			}
		}
	});

	it("says so beforehand, on exactly the events that refuse an edit", async () => {
		const shared = await connect({
			remoteCalendarId: "shared-calendar@example.com",
		});
		const objects = [
			await arrived(),
			await arrived(organizedBy(OWN, GUEST)),
			await arrived(organizedBy(ELSEWHERE, OWN)),
			await invited(),
			// The person's own address organizes nothing in a calendar they share.
			await arrived(organizedBy("reader@example.com", GUEST), shared),
			await arrived(organizedBy("shared-calendar@example.com"), shared),
		];
		const shown = await list();
		const marks: boolean[] = [];
		for (const object of objects) {
			const isMarked = (await read(object)).organizedElsewhere === true;
			const dates = shown.filter(
				(instance) => instance.calendarObjectId === object.calendarObjectId,
			);
			assert.ok(dates.length > 0);
			for (const date of dates) {
				assert.equal(date.organizedElsewhere === true, isMarked);
			}
			const { statusCode } = await update(object, { summary: "Retro" });
			assert.equal(statusCode === 400, isMarked);
			marks.push(isMarked);
		}
		assert.deepEqual(marks, [false, false, true, true, true, false]);
	});
});

describe("a refused edit in a connected calendar", () => {
	it("refuses a change of this and following", async () => {
		const object = await arrived([DAILY]);

		await assertRefused(
			() => update(object, { summary: "Retro" }, on(DAY_3, "Following")),
			400,
			"scope_not_supported",
		);
	});

	it("queues a read of the calendar when the person turns it on, and only then", async () => {
		const queue = recordingQueue();
		const patch = (requestBody: Record<string, unknown>) =>
			CalendarDetailOperations.CalendarDetailOperations_updateCalendar(
				contextOf({
					params: { calendarId: calendar.calendarId },
					requestBody,
				}),
				{
					...caller,
					client: { ...client, queues: { calendar: queue } },
				},
			);

		await patch({ subscriptionEnabled: false });
		await patch({ displayName: "Our team" });
		assert.equal(queue.sent.length, 0);
		await patch({ subscriptionEnabled: true });

		assert.deepEqual(
			queue.sent.map(({ body }) => [
				body.type,
				body.accountId,
				body.calendarId,
			]),
			[["SYNC_CALENDAR", accountId, calendar.calendarId]],
		);
	});

	it("saves nothing when a series with two repeat rules can't move", async () => {
		const object = await arrived([DAILY, "RRULE:FREQ=WEEKLY;COUNT=5"]);

		await assertRefused(
			() =>
				update(object, {
					start: "2026-09-02T09:00:00Z",
					end: "2026-09-02T10:00:00Z",
				}),
			400,
			"unmovable_recurrence_rule",
		);
	});

	it("refuses an edit when the calendar was turned off in the meantime", async () => {
		const object = await arrived();
		overtakeWith(() =>
			client.calendarStore.commit([
				{
					kind: "UpdateCollection",
					accountConfigId: calendar.accountConfigId,
					calendarId: calendar.calendarId,
					patch: { subscriptionEnabled: false },
				},
			]),
		);

		await assertRefused(
			() => update(object, { summary: "Retro" }),
			400,
			"read_only_calendar",
		);
	});

	const refusesAll = async () => {
		const object = (await storedIn(calendar))[0];
		assert.ok(object);
		for (const edit of [
			() => create({}),
			() => update(object, { summary: "Retro" }),
			() => update(object, { answer: "Accepted" }),
			() => remove(object),
		]) {
			await assertRefused(edit, 400, "read_only_calendar");
		}
	};

	for (const [title, settings] of [
		["that the person can only look at", { readOnly: true }],
		["that is turned off", { subscriptionEnabled: false }],
	] as const) {
		it(`refuses all edits in a calendar ${title}`, async () => {
			await arrived();
			await client.calendarStore.commit([
				{
					kind: "UpdateCollection",
					accountConfigId: calendar.accountConfigId,
					calendarId: calendar.calendarId,
					patch: settings,
				},
			]);
			await refusesAll();
		});
	}

	it("refuses all edits when the account no longer syncs calendars", async () => {
		await arrived();
		await client.account.update(accountId, {
			syncedServices: [AccountService.Mail],
		});
		await refusesAll();
	});
});

describe("an edit whose job can't be queued", () => {
	it("tells the person, is taken back, and goes out when they save again", async () => {
		const object = await arrived();
		const ifMatch = { "if-match": object.etag };
		const edit = (headers = {}) =>
			update(object, { summary: "Retro" }, {}, headers);
		beforeSend = async () => {
			throw new Error("the queue is down");
		};

		const error = await edit(ifMatch).then(
			() => assert.fail("the request has to fail"),
			(thrown: unknown) => thrown,
		);

		assert.equal((await handleError(error)).statusCode, 500);
		assert.equal((await stored(object)).summary, "Planning");
		assert.equal(await changeOf(object), null);

		beforeSend = async () => {};
		await edit(ifMatch);
		assert.equal(jobs.length, 1);
		await assertQueued(object);
	});

	it("leaves a newer edit that was saved meanwhile", async () => {
		const object = await arrived();
		beforeSend = async () => {
			beforeSend = async () => {};
			await update(object, { summary: "Demo" });
			throw new Error("the answer got lost");
		};

		await assert.rejects(
			update(object, { summary: "Retro" }),
			/the answer got lost/,
		);

		assert.equal((await stored(object)).summary, "Demo");
		assert.equal(jobs.length, 1);
		await assertQueued(object);
	});
});

describe("taking a sign-in or its whole account away", () => {
	let purges: ReturnType<typeof recordingQueue>;

	beforeEach(async () => {
		purges = recordingQueue();
		await client.account.update(accountId, {
			authType: AccountAuthType.Password,
			provider: "example",
		});
	});

	const params = () => ({ params: { accountId } });
	const removals = {
		"the sign-in": () =>
			AccountSignInOperations.AccountSignInOperations_disconnectSignIn(
				contextOf(params()),
				caller,
			),
		"the account": () =>
			AccountDetailOperations.AccountDetailOperations_deleteAccount(
				contextOf({
					...params(),
					query: { confirmation: "reader@example.com" },
				}),
				{
					...caller,
					client: { ...caller.client, queues: { accountFanout: purges } },
				},
			),
	};

	const deleteMe = () =>
		MeOperations.MeOperations_deleteMe(
			contextOf({ requestBody: { confirmEmail: caller.identity.email } }),
			{
				...caller,
				deleteSignIn: async () => {},
				client: { ...caller.client, queues: { accountFanout: purges } },
			},
		);
	for (const [what, take] of Object.entries(removals)) {
		it(`takes ${what} with a change on its way and one that was put back`, async () => {
			const [sent, refused] = [await arrived(), await arrived()];
			await update(sent, { summary: "Retro" });
			await update(refused, { summary: "Demo" });
			await settleAs(refused, { state: "PutBack", reason: "No." });

			await take();

			assert.equal(await changeOf(sent), null);
			assert.equal(await changeOf(refused), null);
			assert.deepEqual(await storedIn(calendar), []);
			const { oauthRefreshTokenHash } = await client.account.get(accountId);
			assert.equal(oauthRefreshTokenHash, undefined);
		});
	}

	it("takes the whole Remit account with the changes of all its accounts", async () => {
		const object = await arrived();
		await update(object, { summary: "Retro" });
		const { accountConfigId, sub } = caller.identity;
		const other = await client.account.create({
			...(await client.account.get(accountId)),
			accountId: undefined,
			username: "second@example.com",
			email: "second@example.com",
		});
		accountId = other.accountId;
		const second = await connect({ remoteCalendarId: "second@example.com" });
		await create({ calendarId: second.calendarId, summary: "Demo" });

		await deleteMe();

		assert.deepEqual(await listed(), []);
		const { state, deletedAt } =
			await client.accountConfig.get(accountConfigId);
		assert.equal(state, "deleting");
		assert.ok(deletedAt);
		assert.deepEqual(
			purges.sent.map(({ body }) => body),
			[{ type: "AccountDelete", accountConfigId }],
		);
	});

	it("goes on with a removal of the whole Remit account that is asked for again", async () => {
		const object = await arrived();
		await update(object, { summary: "Retro" });

		for (const _ of ["first", "again"])
			assert.equal((await deleteMe()).statusCode, 202);

		assert.equal(purges.sent.length, 2);
	});

	it("saves no change once the whole Remit account is being removed", async () => {
		const object = await arrived();
		await deleteMe();
		jobs = [];

		await assert.rejects(update(object, { summary: "Retro" }), {
			statusCode: 409,
		});

		assert.equal(await changeOf(object), null);
		assert.deepEqual(jobs, []);
		assert.equal((await stored(object)).etag, object.etag);
	});
});

describe("the list of changes", () => {
	it("has each change that is on its way or was put back, also in a calendar that is off", async () => {
		const [edited, moved, removed] = [
			await arrived(),
			await arrived([DAILY]),
			await arrived(),
		];
		await update(edited, { summary: "Retro" });
		await update(
			moved,
			{ start: "2026-09-03T12:00:00Z", end: "2026-09-03T13:00:00Z" },
			on(DAY_3),
		);
		await remove(removed);
		const refused = await arrived();
		await update(refused, { summary: "Demo" });
		await settleAs(refused, { state: "PutBack", reason: "No." }, refused);
		await client.calendarCollection.update(
			calendar.accountConfigId,
			calendar.calendarId,
			{ subscriptionEnabled: false },
		);

		assert.deepEqual(
			(await listed())
				.map(({ summary, start, change }) => [
					change.kind,
					change.state,
					summary,
					new Date(start).toISOString(),
				])
				.sort(),
			[
				["Delete", "Pending", "Planning", "2026-09-01T09:00:00.000Z"],
				["Put", "Pending", "Planning", "2026-09-03T09:00:00.000Z"],
				["Put", "Pending", "Retro", "2026-09-01T09:00:00.000Z"],
				["Put", "PutBack", "Planning", "2026-09-01T09:00:00.000Z"],
			],
		);
	});
});

describe("a calendar that is turned off", () => {
	const busy = async (): Promise<unknown[]> => {
		const answer =
			(await CalendarFreeBusyOperations.CalendarFreeBusyOperations_listCalendarFreeBusy(
				contextOf({ query: WINDOW }),
				caller,
			)) as Answer;
		return answer.items as unknown[];
	};
	const listedAs = async (query: Record<string, string>): Promise<unknown> =>
		(
			(await CalendarEventOperations.CalendarEventOperations_listCalendarEvents(
				contextOf({ query: { ...WINDOW, ...query } }),
				caller,
			)) as Answer
		).items;

	const turns: Record<string, (isOn: boolean) => Promise<unknown>> = {
		"the calendar": (subscriptionEnabled) =>
			client.calendarCollection.update(
				calendar.accountConfigId,
				calendar.calendarId,
				{ subscriptionEnabled },
			),
		"the calendars of its account": (isOn) =>
			client.account.update(accountId, {
				syncedServices: isOn
					? [AccountService.Mail, AccountService.Calendar]
					: [AccountService.Mail],
			}),
	};

	for (const [what, turn] of Object.entries(turns)) {
		it(`gives no events and no booked times with ${what} off, and gives them back`, async () => {
			const object = await arrived();
			const { calendarId, calendarObjectId } = object;
			await update(object, { summary: "Retro" });
			const before = { events: await list(), busy: await busy() };
			assert.equal(before.events.length, 1);
			assert.equal(before.busy.length, 1);

			await turn(false);

			assert.deepEqual(await list(), []);
			assert.deepEqual(await busy(), []);
			assert.deepEqual(await listedAs({ calendarId }), []);
			assert.deepEqual(await listedAs({ calendarObjectId }), []);
			assert.match((await stored(object)).icalData, /SUMMARY:Retro/);

			await turn(true);

			assert.deepEqual({ events: await list(), busy: await busy() }, before);
		});
	}
});
