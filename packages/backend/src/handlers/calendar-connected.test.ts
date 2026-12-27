import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import type { AccountOpenChangesResponse } from "@remit/api-openapi-types";
import { prepareCalendarObject } from "@remit/calendar-service";
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	ConnectCalendarWrite,
	PutCalendarChangeInput,
} from "@remit/data-ports";
import { linkedProviderOf } from "@remit/data-ports/account-sign-in";
import type { PushCalendarChangeEvent } from "@remit/data-ports/calendar-events";
import { base36uuid, deriveAccountConfigId } from "@remit/data-ports/id";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	AccountAuthType,
	AccountService,
	CalendarChangeState,
	ConnectionState,
} from "@remit/domain-enums";
import type { Context } from "openapi-backend";
import { testApiConfig } from "../config/test-config.js";
import { handleError } from "../error.js";
import type { RemitClient } from "../service/data-client.js";
import type { HandlerContext } from "../types.js";
import {
	AccountDetailOperations,
	AccountOpenChangeOperations,
} from "./account.js";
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

/** The person's answer to the change of this event that waits for them. */
const resolve = async (
	object: { calendarObjectId: string },
	keep: "Mine" | "Theirs",
	changeId?: string,
): Promise<Answer> =>
	CalendarChangeOperations.CalendarEventChangeOperations_resolveCalendarChange(
		contextOf({
			params: { calendarObjectId: object.calendarObjectId },
			requestBody: {
				changeId: changeId ?? (await openChange(object)).changeId,
				keep,
			},
		}),
		caller,
	) as Promise<Answer>;

const on = (recurrenceId: string, scope = "This") => ({ scope, recurrenceId });

const list = async (): Promise<Record<string, unknown>[]> => {
	const answer =
		(await CalendarEventOperations.CalendarEventOperations_listCalendarEvents(
			contextOf({ query: WINDOW }),
			caller,
		)) as Answer;
	return answer.items as Record<string, unknown>[];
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

/** A write that the sending job started. */
const ATTEMPT = {
	writeId: "write-1",
	version: "7",
	icalData: "sent",
	sentAgain: false,
};

const DAILY = "RRULE:FREQ=DAILY;COUNT=5";
const organizedBy = (email: string, ...guests: string[]) => [
	`ORGANIZER:mailto:${email}`,
	...guests.map(
		(guest) => `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${guest}`,
	),
];

/** Puts the open change where the sending job would leave it. */
const settleAs = async (
	object: CalendarObjectItem,
	patch: Partial<PutCalendarChangeInput>,
): Promise<void> => {
	const { accountId: _account, ...change } = await openChange(object);
	await client.calendarStore.commit([
		{ kind: "RequireConnectedCalendar", calendar },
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
		assert.equal(change.icalData, object.icalData);
		assert.deepEqual(
			[change.kind, change.state, change.recurrenceId],
			["Put", "Pending", ""],
		);
		assert.equal(jobs.length, 1);
		await assertQueued(object);
		assert.deepEqual(answer.sends, []);
		assert.deepEqual(answer.change, {
			changeId: change.changeId,
			recurrenceId: "",
			kind: "Put",
			state: "Pending",
			atProvider: false,
			reason: "",
			icalData: object.icalData,
		});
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
		assert.equal(change.baseIcalData, "");
		assert.match(change.icalData, /SUMMARY:Retro/);
		assert.match(change.icalData, /ATTENDEE/);
		assert.equal(jobs.length, 2);
		await assertQueued(object);

		await made({ attendees: [] });
		assert.doesNotMatch((await openChange(object)).icalData, /ATTENDEE/);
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

	it("stays in remit's own calendar when the second try is for a connected one", async () => {
		const own = await client.calendarCollection.createExclusive({
			accountConfigId: caller.identity.accountConfigId,
			urlSegment: "work",
			displayName: "Work",
			source: "UserCreated",
		});
		assert.ok(own);
		const { calendarObjectId } = await made({ calendarId: own.calendarId });

		for (const summary of ["Planning", "Retro"]) {
			const again = await made({ summary });
			assert.equal(again.calendarId, own.calendarId);
			assert.deepEqual(
				(await storedIn(own)).map((one) => [one.calendarObjectId, one.summary]),
				[[calendarObjectId, summary]],
			);
		}
		assert.deepEqual(await storedIn(calendar), []);
		assert.deepEqual(jobs, []);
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

	it("waits while its delete still has to reach the provider", async () => {
		const other = await connect({ remoteCalendarId: "other@example.com" });
		const object = await stored(
			(await made()) as unknown as CalendarObjectItem,
		);
		await settleAs(object, { attempt: ATTEMPT });
		await remove(object);

		await assertRefused(made, 409, "change_open");
		await assertRefused(
			() => made({ calendarId: other.calendarId }),
			409,
			"change_open",
		);
	});

	it("waits while the change waits for the person", async () => {
		const object = await stored(
			(await made()) as unknown as CalendarObjectItem,
		);
		await settleAs(object, { state: CalendarChangeState.Conflict });

		await assertRefused(() => made({ summary: "Retro" }), 409, "change_open");
	});
});

describe("a changed event in a connected calendar", () => {
	it("is saved with what the provider had and what it has to get", async () => {
		const object = await arrived();

		const answer = await update(object, { summary: "Retro" });

		const change = await openChange(object);
		const now = await stored(object);
		assert.equal(now.summary, "Retro");
		assert.match(change.baseIcalData, /SUMMARY:Planning/);
		assert.equal(change.icalData, now.icalData);
		assert.equal((answer.change as { atProvider: boolean }).atProvider, true);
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
		assert.match(second.icalData, /SUMMARY:Retro/);
		assert.match(second.icalData, /LOCATION:Room 4/);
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
		for (const part of [change.baseIcalData, change.icalData]) {
			assert.equal(eventsIn(part), 1);
			assert.match(part, /RECURRENCE-ID/);
			assert.doesNotMatch(part, /RRULE/);
		}
		assert.match(change.baseIcalData, /SUMMARY:Planning/);
		assert.match(change.icalData, /SUMMARY:Retro/);
		assert.match(change.icalData, /ATTENDEE/);
		const { icalData } = await stored(object);
		assert.equal(icalData.split("ATTENDEE").length - 1, 1);

		// Only this date shows that it's still on its way.
		assert.deepEqual(
			(await list())
				.filter((instance) => instance.change)
				.map((instance) => instance.recurrenceId),
			[DAY_2],
		);
	});

	it("shows a change of the whole series on each date", async () => {
		const object = await arrived([DAILY]);

		await update(object, { summary: "Retro" });

		const shown = await list();
		assert.equal(shown.length, 5);
		assert.ok(shown.every((instance) => instance.change));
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
		assert.match(change.icalData, /LOCATION:Room 4/);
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
		assert.equal(change.icalData, "");
		await assertQueued(object);
	});

	it("leaves one date out of the series, with a change for that date alone", async () => {
		const object = await arrived([DAILY]);

		await remove(object, {}, on(DAY_2));

		assert.match((await stored(object)).icalData, /EXDATE/);
		const change = await openChange(object);
		assert.deepEqual([change.kind, change.recurrenceId], ["Delete", DAY_2]);
		assert.match(change.baseIcalData, /RECURRENCE-ID/);
		assert.equal(change.icalData, "");
		await assertQueued(object);
	});

	it("shortens the series when the later dates go", async () => {
		const object = await arrived([DAILY]);

		await remove(object, {}, on(DAY_3, "Following"));

		assert.equal((await list()).length, 2);
		const change = await openChange(object);
		assert.deepEqual([change.kind, change.recurrenceId], ["Put", ""]);
		assert.equal(change.icalData, (await stored(object)).icalData);
		assert.notEqual(change.icalData, change.baseIcalData);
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

	it("waits while the change waits for the person", async () => {
		const object = await arrived();
		await update(object, { summary: "Retro" });
		await settleAs(object, { state: CalendarChangeState.Refused });

		await assertRefused(
			() => update(object, { summary: "Demo" }),
			409,
			"change_open",
		);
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
		const change = await openChange(object);
		const own = change.icalData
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
		assert.match(change.icalData, /DECLINED/);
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
	const queueIsDown = async () => {
		throw new Error("the queue is down");
	};

	/** All that a person or a provider can get to see, without the moments of writing. */
	const state = async () => {
		const { accountConfigId } = caller.identity;
		const changes =
			await client.calendarStore.repos.calendarChange.list(accountConfigId);
		return {
			objects: (await storedIn(calendar)).map(({ etag, icalData }) => ({
				etag,
				icalData,
			})),
			dates: (await list()).map(({ recurrenceId, summary }) => [
				recurrenceId,
				summary,
			]),
			changes: changes.map(
				({ createdAt: _, updatedAt: __, ...change }) => change,
			),
		};
	};

	const ifMatch = (object: CalendarObjectItem) => ({ "if-match": object.etag });
	const invited = () => arrived([DAILY, ...organizedBy(ELSEWHERE, OWN, GUEST)]);

	/** The event before the edit, and the edit as an app sends it. */
	const edits: Record<
		string,
		() => Promise<{ kind: "Put" | "Delete"; send: () => Promise<Answer> }>
	> = {
		"a new event": async () => ({ kind: "Put", send: () => create({}) }),
		"a change": async () => {
			const object = await arrived();
			return {
				kind: "Put",
				send: () => update(object, { summary: "Retro" }, {}, ifMatch(object)),
			};
		},
		"a second change of the same part": async () => {
			const object = await arrived();
			await update(object, { summary: "Retro" });
			await settleAs(object, { attempt: ATTEMPT });
			const now = await stored(object);
			return {
				kind: "Put",
				send: () => update(now, { location: "Room 4" }, {}, ifMatch(now)),
			};
		},
		"a change of one date": async () => {
			const object = await arrived([DAILY]);
			return {
				kind: "Put",
				send: () =>
					update(object, { summary: "Retro" }, on(DAY_2), ifMatch(object)),
			};
		},
		"an answer": async () => {
			const object = await invited();
			return {
				kind: "Put",
				send: () => update(object, { answer: "Accepted" }, {}, ifMatch(object)),
			};
		},
		"a delete": async () => {
			const object = await arrived();
			return {
				kind: "Delete",
				send: () => remove(object, {}, {}, ifMatch(object)),
			};
		},
		"a delete of one date": async () => {
			const object = await arrived([DAILY]);
			return {
				kind: "Delete",
				send: () => remove(object, {}, on(DAY_2), ifMatch(object)),
			};
		},
		"a delete of this and following": async () => {
			const object = await arrived([DAILY]);
			return {
				kind: "Put",
				send: () => remove(object, {}, on(DAY_3, "Following"), ifMatch(object)),
			};
		},
		"a delete in the place of a change of one date": async () => {
			const object = await arrived([DAILY]);
			await update(object, { summary: "Retro" }, on(DAY_2));
			const now = await stored(object);
			return {
				kind: "Delete",
				send: () => remove(now, {}, {}, ifMatch(now)),
			};
		},
		"an answer that keeps the person's version": async () => {
			const object = await arrived();
			await update(object, { summary: "Retro" });
			await settleAs(object, { state: "Conflict", reason: "Changed" });
			return { kind: "Put", send: () => resolve(object, "Mine") };
		},
		"an answer that deletes one date after all": async () => {
			const object = await arrived([DAILY]);
			await remove(object, {}, on(DAY_2));
			await settleAs(object, { state: "Conflict", reason: "Changed" });
			return { kind: "Delete", send: () => resolve(object, "Mine") };
		},
		"an answer that takes back a delete": async () => {
			const object = await arrived([DAILY]);
			await remove(object, {}, on(DAY_2));
			await settleAs(object, {
				state: "Unconfirmed",
				attempt: { ...ATTEMPT, icalData: "" },
			});
			return { kind: "Put", send: () => resolve(object, "Theirs") };
		},
		"an answer that makes a deleted event again": async () => {
			const object = await arrived();
			await update(object, { summary: "Retro" });
			await settleAs(object, { state: "Conflict", baseIcalData: "" });
			return { kind: "Put", send: () => resolve(object, "Mine") };
		},
	};

	for (const [title, prepare] of Object.entries(edits)) {
		it(`takes ${title} back, and takes the same request once more`, async () => {
			const { kind, send } = await prepare();
			const earlier = await state();
			const queued = jobs.length;

			beforeSend = queueIsDown;
			for (let tries = 0; tries < 2; tries += 1) {
				const error = await send().then(
					() => assert.fail("the request has to fail"),
					(thrown: unknown) => thrown,
				);
				assert.equal((await handleError(error)).statusCode, 500);
				assert.deepEqual(await state(), earlier);
			}

			beforeSend = async () => {};
			const answer = await send();

			assert.ok(
				answer.statusCode === undefined || answer.statusCode === 200,
				JSON.stringify(answer),
			);
			const { objects, changes } = await state();
			assert.equal(changes.length, 1);
			assert.equal(changes[0]?.kind, kind);
			assert.ok(objects.length <= 1);
			assert.equal(jobs.length, queued + 1);
			assert.equal(jobs.at(-1)?.changeId, changes[0]?.changeId);
		});
	}

	it("doesn't stand in the way of an edit of another part", async () => {
		const object = await arrived([DAILY]);
		beforeSend = queueIsDown;
		await assert.rejects(update(object, { summary: "Retro" }, on(DAY_2)));
		beforeSend = async () => {};

		await update(object, { summary: "Demo" }, on(DAY_3));

		assert.equal((await openChange(object)).recurrenceId, DAY_3);
		await assertQueued(object);
	});

	it("stays when a job had it after all", async () => {
		const object = await arrived();
		beforeSend = async () => {
			await settleAs(object, { attempt: ATTEMPT });
			throw new Error("the answer of the queue got lost");
		};

		const answer = await update(object, { summary: "Retro" });

		assert.equal(answer.summary, "Retro");
		assert.deepEqual((await openChange(object)).attempt, ATTEMPT);
	});

	it("stays when a job takes it right before it goes back", async () => {
		const object = await arrived();
		beforeSend = queueIsDown;
		overtakeWith(() => settleAs(object, { attempt: ATTEMPT }), 2);

		const answer = await update(object, { summary: "Retro" });

		assert.equal(answer.summary, "Retro");
		assert.deepEqual((await openChange(object)).attempt, ATTEMPT);
	});

	it("stays when a newer edit took it along", async () => {
		const object = await arrived();
		beforeSend = async () => {
			beforeSend = async () => {};
			await update(object, { location: "Room 4" });
			throw new Error("the queue is down");
		};

		await update(object, { summary: "Retro" });

		const change = await openChange(object);
		assert.match(change.icalData, /SUMMARY:Retro/);
		assert.match(change.icalData, /LOCATION:Room 4/);
		await assertQueued(object);
	});
});

describe("an answer to a change", () => {
	const asked = async (patch: Partial<PutCalendarChangeInput> = {}) => {
		const object = await arrived();
		await update(object, { summary: "Retro" });
		await settleAs(object, { state: "Conflict", reason: "Changed", ...patch });
		return object;
	};

	const settled = ({ calendarObjectId }: CalendarObjectItem) => {
		const { accountConfigId } = caller.identity;
		return client.calendarStore.commit([
			{ kind: "DeleteChange", accountConfigId, calendarObjectId },
		]);
	};

	it("is refused when the change went out or another took its place", async () => {
		const object = await asked();
		const { changeId } = await openChange(object);
		const late = async () => {
			const { statusCode, body } = await resolve(object, "Mine", changeId);
			return [statusCode, body?.code];
		};

		overtakeWith(() => settleAs(object, { changeId: base36uuid() }));
		assert.deepEqual(await late(), [409, "change_replaced"]);
		await settleAs(object, { changeId, state: "Pending" });
		assert.deepEqual(await late(), [409, "change_replaced"]);
		await settled(object);
		assert.deepEqual(await late(), [409, "change_replaced"]);
		await remove(object);
		await settled(object);
		assert.deepEqual(await late(), [404, "not_found"]);
		assert.equal(jobs.length, 2);
	});

	it("stays when a job had it after all", async () => {
		const object = await asked();
		beforeSend = async () => {
			await settleAs(object, { attempt: ATTEMPT });
			throw new Error("the answer of the queue got lost");
		};

		assert.equal((await resolve(object, "Mine")).summary, "Retro");
		assert.deepEqual((await openChange(object)).attempt, ATTEMPT);
	});

	it("waits while the calendar is off, whatever it is", async () => {
		const object = await asked();
		await client.account.update(accountId, {
			syncedServices: [AccountService.Mail],
		});

		for (const keep of ["Mine", "Theirs"] as const) {
			const { statusCode, body } = await resolve(object, keep);
			assert.deepEqual([statusCode, body?.code], [400, "read_only_calendar"]);
		}
		assert.ok(await changeOf(object));
	});

	it("never takes a version that couldn't be stored for the provider's", async () => {
		// The event still shows the person's own version then.
		const object = await arrived();
		await update(object, { summary: "Retro" });
		const before = await openChange(object);
		await settleAs(object, { state: "Conflict" });
		await resolve(object, "Mine");

		const { baseIcalData, icalData } = await openChange(object);
		assert.deepEqual(
			[baseIcalData, icalData],
			[before.baseIcalData, before.icalData],
		);
	});

	it("takes out an event that nothing of ever left, also when dates of it differ", async () => {
		// An answer to an invitation that the provider doesn't have waits like this.
		const name = "invitation:series";
		const lines = [
			...organizedBy(GUEST, OWN),
			DAILY,
			"END:VEVENT",
			"BEGIN:VEVENT",
			`UID:${name}@example.com`,
			"DTSTAMP:20260801T090000Z",
			"RECURRENCE-ID:20260902T090000Z",
			"DTSTART:20260902T110000Z",
			"DTEND:20260902T120000Z",
			"SUMMARY:Later",
		];
		const object = await arrived(lines, calendar, name);
		const { accountConfigId } = caller.identity;
		const { calendarId, calendarObjectId, resourceName } = object;
		await client.calendarStore.commit([
			{ kind: "RequireConnectedCalendar", calendar },
			{
				kind: "PutChange",
				change: {
					accountConfigId,
					calendarId,
					calendarObjectId,
					resourceName,
					changeId: base36uuid(),
					recurrenceId: "",
					kind: "Put",
					state: "Refused",
					baseIcalData: "",
					// Without the dates that differ, as every change of a whole event.
					icalData: object.icalData.replace(
						/(END:VEVENT\r\n)BEGIN:VEVENT[\s\S]*?END:VEVENT\r\n/,
						"$1",
					),
					reason: "Google doesn't have this invitation.",
				},
			},
		]);

		const again = await resolve(object, "Mine");
		assert.equal(again.calendarObjectId, calendarObjectId);
		await assertQueued(object);
		assert.equal(
			(await stored(object)).icalData.trim(),
			object.icalData.trim(),
		);

		await settleAs(object, { state: "Refused", reason: "Still not there." });
		assert.equal((await resolve(object, "Theirs")).statusCode, 204);
		assert.deepEqual(await storedIn(calendar), []);
		assert.equal(await changeOf(object), null);
		assert.equal(jobs.length, 1);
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
	const look = (): Promise<AccountOpenChangesResponse> =>
		AccountOpenChangeOperations.AccountOpenChangeOperations_listAccountOpenChanges(
			contextOf(params()),
			caller,
		);
	const seen = async (): Promise<string> => (await look()).confirmation;

	const removals = {
		"the sign-in": (confirmation?: string) =>
			AccountSignInOperations.AccountSignInOperations_disconnectSignIn(
				contextOf({ ...params(), query: { confirmation } }),
				caller,
			),
		"the account": (changesConfirmation?: string) =>
			AccountDetailOperations.AccountDetailOperations_deleteAccount(
				contextOf({
					...params(),
					query: { confirmation: "reader@example.com", changesConfirmation },
				}),
				{
					...caller,
					client: { ...caller.client, queues: { accountFanout: purges } },
				},
			),
	};

	const deleteMe = (changesConfirmation?: string) =>
		MeOperations.MeOperations_deleteMe(
			contextOf({
				query: { changesConfirmation },
				requestBody: { confirmEmail: caller.identity.email },
			}),
			{
				...caller,
				client: { ...caller.client, queues: { accountFanout: purges } },
			},
		);
	const lookAtAll = (): Promise<AccountOpenChangesResponse> =>
		MeOperations.MeOperations_listMyOpenChanges(contextOf({}), caller);

	/** Runs `write` when everything was checked, right before the removal lands. */
	const inBetween = (write: () => Promise<unknown>): void => {
		overtakeWith(write);
		const { account } = client;
		caller.client.account = Object.assign(Object.create(account), {
			markRemoved: async (...args: Parameters<typeof account.markRemoved>) => {
				await write();
				return account.markRemoved(...args);
			},
		});
	};

	const assertKept = async (removal: Promise<unknown>): Promise<void> => {
		const error = await removal.then(
			() => assert.fail("nothing may be removed"),
			(thrown: unknown) => thrown,
		);
		const { statusCode, body } = await handleError(error);
		assert.equal(statusCode, 409);
		assert.equal(JSON.parse(body).code, "open_changes");
		const account = await client.account.get(accountId);
		assert.equal(linkedProviderOf(account), "example");
		assert.equal(account.deletedAt, undefined);
		const { accountConfigId } = caller.identity;
		const { deletedAt } = await client.accountConfig.get(accountConfigId);
		assert.equal(deletedAt, undefined);
		assert.equal((await storedIn(calendar)).length > 0, true);
	};

	for (const [what, take] of Object.entries({
		...removals,
		"the whole Remit account": deleteMe,
	})) {
		it(`keeps ${what} while there are changes that the request doesn't cover`, async () => {
			const object = await arrived();
			await update(object, { summary: "Retro" });

			for (const answer of [undefined, "0", "1", `1-${"0".repeat(16)}`]) {
				await assertKept(take(answer));
			}

			assert.match((await openChange(object)).icalData, /SUMMARY:Retro/);
			assert.equal(purges.sent.length, 0);
		});

		it(`keeps ${what} when one change was sent and another was made since`, async () => {
			const sent = await arrived();
			const other = await arrived();
			await update(sent, { summary: "Retro" });
			const confirmation = await seen();
			await client.calendarStore.commit([
				{
					kind: "DeleteChange",
					accountConfigId: calendar.accountConfigId,
					calendarObjectId: sent.calendarObjectId,
				},
			]);
			await update(other, { summary: "Demo" });

			await assertKept(take(confirmation));

			assert.match((await openChange(other)).icalData, /SUMMARY:Demo/);
			assert.equal(purges.sent.length, 0);
		});

		for (const [which, edit] of [
			["the event that waits is edited again", { location: "Room 4" }],
			["another event is made", undefined],
		] as const) {
			it(`keeps ${what} when ${which} at the last moment`, async () => {
				const object = await arrived();
				await update(object, { summary: "Retro" });
				const confirmation = await seen();
				inBetween(() => (edit ? update(object, edit) : create({})));

				await assertKept(take(confirmation));

				const { icalData } = await openChange(object);
				assert.match(icalData, /SUMMARY:Retro/);
				if (edit) assert.match(icalData, /LOCATION:Room 4/);
			});
		}

		for (const [which, keep, prepare] of [
			[
				"their own version",
				"Mine",
				async (object: CalendarObjectItem) => {
					await update(object, { summary: "Retro" });
					await settleAs(object, { state: "Conflict", reason: "Changed" });
				},
			],
			[
				"an event that was deleted, as a new one",
				"Mine",
				async (object: CalendarObjectItem) => {
					await update(object, { summary: "Retro" });
					await settleAs(object, { state: "Conflict", baseIcalData: "" });
				},
			],
			[
				"an event after all that they had deleted",
				"Theirs",
				async (object: CalendarObjectItem) => {
					await remove(object, {}, on(DAY_2));
					await settleAs(object, {
						state: "Unconfirmed",
						attempt: { ...ATTEMPT, icalData: "" },
					});
				},
			],
		] as const) {
			it(`keeps ${what} when the person kept ${which} at the last moment`, async () => {
				const object = await arrived([DAILY]);
				await prepare(object);
				const confirmation = await seen();
				inBetween(() => resolve(object, keep));

				await assertKept(take(confirmation));

				assert.notEqual(await seen(), confirmation);
				assert.equal((await look()).items.length, 1);
			});
		}
	}

	for (const [what, take] of Object.entries(removals)) {
		it(`takes ${what} as confirmed when an answer in between couldn't be queued`, async () => {
			const object = await arrived();
			await update(object, { summary: "Retro" });
			await settleAs(object, { state: "Conflict", reason: "Changed" });
			const confirmation = await seen();
			beforeSend = async () => {
				throw new Error("the queue is down");
			};
			await assert.rejects(resolve(object, "Mine"), /queue is down/);

			await take(confirmation);

			assert.deepEqual(await storedIn(calendar), []);
		});

		it(`takes ${what} with the changes that were seen`, async () => {
			const object = await arrived();
			await update(object, { summary: "Retro" });
			const confirmation = await seen();
			inBetween(() => settleAs(object, { attempt: ATTEMPT }));

			await take(confirmation);

			assert.equal(await changeOf(object), null);
			assert.deepEqual(await storedIn(calendar), []);
			const { oauthRefreshTokenHash } = await client.account.get(accountId);
			assert.equal(oauthRefreshTokenHash, undefined);
		});

		it(`takes ${what} without a confirmation when no change is open`, async () => {
			await arrived();

			await take();

			assert.deepEqual(await storedIn(calendar), []);
		});
	}

	it("takes the whole Remit account only with the changes of all its accounts", async () => {
		const object = await arrived();
		await update(object, { summary: "Retro" });
		const ofOneAccount = await seen();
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

		await assertKept(deleteMe(ofOneAccount));
		const { items, confirmation } = await lookAtAll();
		assert.deepEqual(
			items.map(({ calendarId, summary }) => [calendarId, summary]),
			[
				[calendar.calendarId, "Retro"],
				[second.calendarId, "Demo"],
			],
		);

		await deleteMe(confirmation);

		assert.deepEqual((await lookAtAll()).items, []);
		const { state, deletedAt } =
			await client.accountConfig.get(accountConfigId);
		assert.equal(state, "deleting");
		assert.ok(deletedAt);
		assert.deepEqual(
			purges.sent.map(({ body }) => body),
			[{ type: "AccountDelete", accountConfigId, userId: sub }],
		);
	});

	it("goes on with a removal of the whole Remit account that is asked for again", async () => {
		const object = await arrived();
		await update(object, { summary: "Retro" });
		const { confirmation } = await lookAtAll();

		for (const answer of [confirmation, confirmation, undefined])
			assert.equal((await deleteMe(answer)).statusCode, 202);

		assert.equal(purges.sent.length, 3);
	});

	it("takes the whole Remit account without a confirmation when no change is open", async () => {
		await arrived();

		assert.equal((await deleteMe()).statusCode, 202);
	});

	it("saves no change once the whole Remit account is being removed", async () => {
		const object = await arrived();
		await deleteMe();
		jobs = [];

		await assert.rejects(update(object, { summary: "Retro" }), {
			statusCode: 409,
		});

		assert.deepEqual((await lookAtAll()).items, []);
		assert.deepEqual(jobs, []);
		assert.equal((await stored(object)).etag, object.etag);
	});

	it("says which changes would go, also in a calendar that is off", async () => {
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
		await client.calendarCollection.update(
			calendar.accountConfigId,
			calendar.calendarId,
			{ subscriptionEnabled: false },
		);

		const { items } = await look();

		assert.deepEqual(
			items
				.map(({ summary, start, change }) => [
					change.kind,
					summary,
					new Date(start).toISOString(),
				])
				.sort(),
			[
				["Delete", "Planning", "2026-09-01T09:00:00.000Z"],
				["Put", "Planning", "2026-09-03T12:00:00.000Z"],
				["Put", "Retro", "2026-09-01T09:00:00.000Z"],
			],
		);
	});

	it("says nothing about the account of somebody else", async () => {
		caller.identity.accountConfigId = base36uuid();

		await assert.rejects(look(), { statusCode: 404 });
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
			assert.match((await openChange(object)).icalData, /SUMMARY:Retro/);

			await turn(true);

			assert.deepEqual({ events: await list(), busy: await busy() }, before);
		});
	}
});
