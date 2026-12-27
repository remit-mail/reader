import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
	after,
	before,
	beforeEach,
	describe,
	it,
	type TestContext,
} from "node:test";
import { setTimeout } from "node:timers/promises";
import { publicHandlers } from "@remit/backend/handlers";
import { type ApiConfig, serveApi } from "@remit/backend/serve";
import {
	deleteCalendarObjectWrite,
	prepareCalendarObject,
} from "@remit/calendar-service";
import type {
	CalendarCollectionItem,
	CalendarObjectItem,
	ConnectCalendarWrite,
	PutCalendarChangeInput,
} from "@remit/data-ports";
import type { SyncCalendarEvent } from "@remit/data-ports/calendar-events";
import { CalendarOvertakenError } from "@remit/data-ports/errors";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import {
	AccountService,
	CalendarChangeKind,
	CalendarChangeState,
} from "@remit/domain-enums";
import { startFakeGoogle } from "@remit/fake-google";
import {
	type ListedProvider,
	RefreshTokenError,
	type RemoteCalendar,
} from "@remit/mail-oauth-service";
import { encryptRefreshToken } from "@remit/mailbox-service/account-credentials";
import { googleProvider } from "@remit/provider-google";
import type { ProcessContext } from "../context.js";
import type { WorkerEvent } from "../events.js";
import { processEvent } from "../processor.js";
import {
	event,
	MadeUpProvider,
	PROVIDER,
} from "../test-helpers/made-up-provider.js";
import { openStore, type World } from "../test-helpers/test-world.js";

const TEAM = "team-calendar@example.com";
const DAY_1 = "2026-09-01T09:00:00Z";
const DAY_2 = "2026-09-02T09:00:00Z";
const DAY_3 = "2026-09-03T09:00:00Z";
const DAILY = "RRULE:FREQ=DAILY;COUNT=3";

const stampOf = (instant: string) => instant.replace(/[-:]/g, "");
const at = (start: string) => [`DTSTART:${stampOf(start)}`, "DURATION:PT1H"];
const planning = (id: string, ...lines: string[]) =>
	event(id, ...at(DAY_1), ...lines);
const dateOf = (id: string, slot: string, ...lines: string[]) =>
	event(id, `RECURRENCE-ID:${stampOf(slot)}`, ...lines);

let store: Awaited<ReturnType<typeof openStore>>;
let w: World;
let provider: MadeUpProvider;
let calendar: CalendarCollectionItem;

before(async () => {
	store = await openStore();
});
after(() => store.close());

const TOKENS: ProcessContext["oauth"] = {
	getAccessToken: async () => ({
		accessToken: "access",
		expiresAt: 0,
		grantedScopes: [],
	}),
};

const contextFor = (
	overrides: Partial<ProcessContext> = {},
	listed: ListedProvider = provider.listed(),
) => {
	const { client = w.client, ...others } = overrides;
	return w.ctx({
		oauth: TOKENS,
		client: { ...client, providers: async () => [listed] },
		...others,
	});
};

const calendars = async (): Promise<CalendarCollectionItem[]> =>
	(
		await w.client.calendarCollection.listByAccountConfig(
			w.account.accountConfigId,
		)
	).filter(({ accountId }) => accountId === w.account.accountId);

const connect = async (
	settings: Partial<ConnectCalendarWrite["calendar"]> = {},
): Promise<CalendarCollectionItem> => {
	const { accountConfigId, accountId } = w.account;
	const remoteCalendarId = settings.remoteCalendarId ?? TEAM;
	await w.client.calendarStore.commit([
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
	const found = (await calendars()).find(
		(one) => one.remoteCalendarId === remoteCalendarId,
	);
	assert.ok(found);
	return found;
};

beforeEach(async () => {
	w = await store.world();
	await w.client.account.update(w.account.accountId, {
		provider: PROVIDER,
		oauthRefreshTokenHash: await encryptRefreshToken(
			"refresh",
			w.client.secrets,
		),
		syncedServices: [AccountService.Mail, AccountService.Calendar],
	});
	provider = new MadeUpProvider();
	calendar = await connect();
});

const run = (job: WorkerEvent, ctx = contextFor()) =>
	processEvent(job, ctx, 1, async () => 3);

const job = (
	{ calendarId }: { calendarId?: string } = calendar,
	timestamp = Date.now(),
): SyncCalendarEvent => ({
	type: "SYNC_CALENDAR",
	eventId: "read",
	timestamp,
	accountId: w.account.accountId,
	accountConfigId: w.account.accountConfigId,
	...(calendarId && { calendarId }),
});

const row = async (): Promise<CalendarCollectionItem> => {
	const found = (await calendars()).find(
		({ calendarId }) => calendarId === calendar.calendarId,
	);
	assert.ok(found);
	return found;
};

const stored = (): Promise<CalendarObjectItem[]> =>
	w.client.calendarObject.listByCalendar(calendar.calendarId);

const summaries = async (): Promise<string[]> =>
	(await stored()).map(({ summary }) => summary ?? "").sort();

const storedAs = async (eventId: string): Promise<CalendarObjectItem> => {
	const found = await w.client.calendarObject.findByResourceName(
		calendar.calendarId,
		eventId,
	);
	assert.ok(found);
	return found;
};

/** What the calendar shows: each start with its title. */
const shown = async (): Promise<string[]> =>
	(
		await w.client.calendarStore.repos.calendarEventIndex.listByStartRange(
			calendar.calendarId,
			"2026-01-01T00:00:00.000Z",
			"2027-12-31T00:00:00.000Z",
		)
	).map(({ startAt, summary }) => `${startAt.slice(0, 16)} ${summary}`);

const changeOf = (eventId: string) =>
	w.client.calendarStore.repos.calendarChange.find(
		w.account.accountConfigId,
		deriveCalendarObjectId(calendar.calendarId, eventId),
	);

/** A person's change to an event, with the event the way they left it. */
const changeInRemit = async (
	eventId: string,
	icalData: string,
	change: Partial<PutCalendarChangeInput> = {},
): Promise<void> => {
	const { accountConfigId } = w.account;
	const { calendarId } = calendar;
	const object = await prepareCalendarObject(calendar, {
		accountConfigId,
		calendarId,
		resourceName: eventId,
		icalData,
	});
	assert.ok(object.ok);
	await w.client.calendarStore.commit([
		{ kind: "RequireConnectedCalendar", calendar: await row() },
		object.value,
		{
			kind: "PutChange",
			change: {
				calendarObjectId: deriveCalendarObjectId(calendarId, eventId),
				calendarId,
				resourceName: eventId,
				accountConfigId,
				recurrenceId: "",
				changeId: "change-1",
				kind: CalendarChangeKind.Put,
				state: CalendarChangeState.Pending,
				baseIcalData: planning(eventId, "SUMMARY:Planning"),
				icalData,
				reason: "",
				...change,
			},
		},
	]);
};

const deleteInRemit = async (eventId: string): Promise<void> => {
	const { accountConfigId } = w.account;
	const { calendarId } = calendar;
	await w.client.calendarStore.commit([
		deleteCalendarObjectWrite({
			accountConfigId,
			calendarId,
			calendarObjectId: deriveCalendarObjectId(calendarId, eventId),
		}),
	]);
};

/** What the sending job leaves once the provider took the change. */
const settle = async (eventId: string): Promise<void> => {
	const change = await changeOf(eventId);
	assert.ok(change);
	const { accountConfigId, calendarObjectId, icalData } = change;
	const object = await prepareCalendarObject(calendar, {
		accountConfigId,
		calendarId: calendar.calendarId,
		resourceName: eventId,
		icalData,
	});
	assert.ok(object.ok);
	await w.client.calendarStore.commit([
		{ kind: "RequireConnectedCalendar", calendar: await row() },
		object.value,
		{ kind: "DeleteChange", accountConfigId, calendarObjectId },
	]);
};

/** Of each read, whether it asked the provider for the whole calendar. */
const readsInFull = (): boolean[] =>
	provider.reads.map(({ cursor }) => cursor === "");

const queuedOf = (type: string) =>
	w.queue.sent.filter(({ body }) => body.type === type);

describe("a read of a connected calendar", () => {
	it("brings in what was made, changed and deleted since the last one", async () => {
		provider.put("kept", planning("kept", "SUMMARY:Kept"));
		provider.put("moved", planning("moved", "SUMMARY:Moved"));
		provider.put("dropped", planning("dropped", "SUMMARY:Dropped"));
		await run(job());
		const before = await storedAs("kept");

		provider.put("moved", event("moved", ...at(DAY_2), "SUMMARY:Moved"));
		provider.put("made", planning("made", "SUMMARY:Made"));
		provider.cancel("dropped");
		const requestedAt = Date.now() + 60_000;
		await run(job(calendar, requestedAt));

		assert.deepEqual(await shown(), [
			"2026-09-01T09:00 Kept",
			"2026-09-01T09:00 Made",
			"2026-09-02T09:00 Moved",
		]);
		assert.deepEqual(await storedAs("kept"), before);
		const { syncCursor, subscriptionCheckedAt, subscriptionError } =
			await row();
		assert.deepEqual(readsInFull(), [true, false, false]);
		assert.notEqual(syncCursor, provider.reads[2]?.cursor);
		// Whoever asked has a clock that runs ahead.
		assert.equal(subscriptionCheckedAt, requestedAt);
		assert.equal(subscriptionError, "");
	});

	it("writes no event again when nothing changed", async () => {
		provider.put("daily", planning("daily", DAILY, "SUMMARY:Daily"));
		provider.put(
			"daily",
			dateOf("daily", DAY_2, ...at(DAY_3), "SUMMARY:Late"),
			DAY_2,
		);
		await run(job());
		const { syncSequence } = await row();

		provider.expireCursors();
		await run(job());

		assert.equal((await row()).syncSequence, syncSequence);
	});

	for (const [stop, arrange, error] of [
		[
			"the provider stops halfway",
			() => {
				provider.afterPart = (handedOver) => {
					if (handedOver === 120) throw new Error("the line was cut");
				};
				return w.client;
			},
			/the line was cut/,
		],
		[
			"the answer to a commit gets lost",
			() => {
				const { repos } = w.client.calendarStore;
				let commits = 0;
				return {
					...w.client,
					calendarStore: {
						repos,
						commit: async (
							writes: Parameters<typeof w.client.calendarStore.commit>[0],
						) => {
							const report = await w.client.calendarStore.commit(writes);
							commits += 1;
							if (commits === 1) throw new Error("no answer");
							return report;
						},
					},
				};
			},
			/no answer/,
		],
	] as const) {
		it(`repeats without doubles when ${stop}`, async () => {
			const names = Array.from({ length: 150 }, (_, index) =>
				String(index).padStart(3, "0"),
			);
			for (const name of names) {
				provider.put(name, planning(name, `SUMMARY:${name}`));
			}
			const client = arrange();

			await assert.rejects(run(job(), contextFor({ client })), error);
			const half = await summaries();
			assert.ok(half.length > 0 && half.length < 150, `${half.length} stored`);
			assert.equal((await row()).syncCursor, "");

			provider.afterPart = () => {};
			await run(job());
			assert.deepEqual(await summaries(), names);
			assert.notEqual((await row()).syncCursor, "");
		});
	}

	it("lets the slower of two reads store nothing, read again and miss nothing", async () => {
		provider.put("event", planning("event", "SUMMARY:First"));
		await run(job());
		provider.put("event", planning("event", "SUMMARY:Second"));

		provider.beforeDone = async () => {
			provider.beforeDone = () => {};
			provider.put("event", planning("event", "SUMMARY:Third"));
			provider.put("other", planning("other", "SUMMARY:Other"));
			await run(job());
		};
		await assert.rejects(run(job()), CalendarOvertakenError);
		assert.deepEqual(await summaries(), ["Other", "Third"]);

		provider.put("event", planning("event", "SUMMARY:Fourth"));
		await run(job());
		assert.deepEqual(await summaries(), ["Fourth", "Other"]);
	});

	it("keeps every event visible while it reads the whole calendar again", async () => {
		for (const name of ["a", "b", "c"]) {
			provider.put(name, planning(name, `SUMMARY:${name}`));
		}
		await run(job());
		provider.forget("b");
		provider.expireCursors();
		const during: string[][] = [];
		provider.beforeDone = async () => {
			during.push(await summaries());
		};

		await run(job());

		assert.deepEqual(during[0], ["a", "b", "c"]);
		assert.deepEqual(await summaries(), ["a", "c"]);
	});

	/** The provider changes while it hands over the whole calendar. */
	const changeMeanwhile = (): void => {
		for (const name of ["changed", "dropped"]) {
			provider.put(name, planning(name, `SUMMARY:${name}`));
		}
		provider.beforeDone = () => {
			provider.beforeDone = () => {};
			provider.put("changed", planning("changed", "SUMMARY:Changed"));
			provider.put("made", planning("made", "SUMMARY:Made"));
			provider.cancel("dropped");
		};
	};

	it("brings in what changed while it read the whole calendar", async () => {
		changeMeanwhile();

		await run(job());

		assert.deepEqual(await summaries(), ["Changed", "Made"]);
		assert.deepEqual(readsInFull(), [true, false]);
	});

	it("reads the whole calendar once more when a person wrote in it meanwhile", async () => {
		changeMeanwhile();
		const { beforeDone } = provider;
		provider.beforeDone = async () => {
			await beforeDone();
			await changeInRemit("mine", planning("mine", "SUMMARY:Mine"));
		};

		await run(job());

		assert.deepEqual(await summaries(), ["Changed", "Made", "Mine"]);
		assert.deepEqual(readsInFull(), [true, true]);
	});

	it("goes on from the cursor when it was cut off after it read the whole calendar", async () => {
		changeMeanwhile();
		const { beforeDone } = provider;
		provider.beforeDone = async () => {
			await beforeDone();
			provider.beforeDone = () => {
				throw new Error("the line was cut");
			};
		};
		await assert.rejects(run(job()), /the line was cut/);
		provider.beforeDone = () => {};

		await run(job());

		assert.deepEqual(await summaries(), ["Changed", "Made"]);
		assert.deepEqual(readsInFull(), [true, false, false]);
	});

	it("ends when the provider takes back every cursor it gave", async () => {
		provider.put("event", planning("event", "SUMMARY:Event"));
		provider.beforeDone = () => provider.expireCursors();

		await run(job());

		assert.deepEqual(readsInFull(), [true, false, true]);
		assert.deepEqual(await summaries(), ["Event"]);
	});

	it("takes nothing away when a read of the whole calendar fails", async () => {
		provider.put("gone", planning("gone", "SUMMARY:Gone"));
		await run(job());
		provider.forget("gone");
		provider.expireCursors();
		provider.beforeDone = () => {
			throw new Error("503 from the provider");
		};

		await assert.rejects(run(job()), /503/);

		assert.deepEqual(await summaries(), ["Gone"]);
		const { subscriptionError, subscriptionCheckedAt } = await row();
		assert.equal(subscriptionError, "503 from the provider");
		assert.ok(subscriptionCheckedAt > 0);
	});

	it("keeps an event it can't read, and says so on the calendar", async () => {
		provider.put("garbled", planning("garbled", "SUMMARY:Garbled"));
		provider.put("fine", planning("fine", "SUMMARY:Fine"));
		await run(job());
		provider.garble("garbled");
		provider.expireCursors();

		await run(job());

		assert.deepEqual(await summaries(), ["Fine", "Garbled"]);
		assert.equal((await row()).subscriptionError, "1 event could not be read");
	});

	it("stores nothing more once the calendar is turned off", async () => {
		provider.put("event", planning("event", "SUMMARY:Event"));
		provider.beforeDone = async () => {
			await w.client.calendarCollection.update(
				w.account.accountConfigId,
				calendar.calendarId,
				{ subscriptionEnabled: false },
			);
		};

		await assert.rejects(run(job()), CalendarOvertakenError);
		await run(job());

		assert.deepEqual(await summaries(), []);
		assert.equal(provider.reads.length, 1);
	});

	it("reads nothing for an account that doesn't sync its calendar", async () => {
		await w.client.account.update(w.account.accountId, {
			syncedServices: [AccountService.Mail],
		});

		await run(job());
		await run(job({}));

		assert.deepEqual(provider.reads, []);
		assert.deepEqual(w.queued(), []);
	});

	it("says on the calendar that the sign-in ended, and isn't tried again", async () => {
		const oauth: ProcessContext["oauth"] = {
			getAccessToken: async () => {
				throw new RefreshTokenError({
					kind: "reauth-required",
					code: "invalid_grant",
				});
			},
		};

		await run(job(), contextFor({ oauth }));

		assert.notEqual((await row()).subscriptionError, "");
	});

	it("is not started by a sync of the mail", async () => {
		await w.folder("INBOX");
		await run({
			type: "SYNC_MAILBOXES",
			eventId: "mail",
			timestamp: Date.now(),
			accountId: w.account.accountId,
			explicitRequest: true,
		});

		assert.deepEqual(queuedOf("SYNC_CALENDAR"), []);
		assert.deepEqual(provider.reads, []);
	});
});

describe("a read of a whole calendar in pages", () => {
	const idOf = (name: string) =>
		deriveCalendarObjectId(calendar.calendarId, name);
	let names: string[];

	beforeEach(async () => {
		names = Array.from({ length: 450 }, (_, index) => `event-${index}`).sort(
			(a, b) => (idOf(a) < idOf(b) ? -1 : 1),
		);
		for (const name of names) {
			provider.put(name, planning(name, `SUMMARY:${name}`));
		}
		await run(job());
		provider.expireCursors();
	});

	/** Counts the events of each page, and runs each of `between` after the next. */
	const watchPages = (
		t: TestContext,
		...between: (() => Promise<void>)[]
	): number[] => {
		const { calendarObject } = w.client.calendarStore.repos;
		const list = calendarObject.listInIdOrder.bind(calendarObject);
		const pages: number[] = [];
		t.mock.method(
			calendarObject,
			"listInIdOrder",
			async (...args: Parameters<typeof list>) => {
				await between[pages.length - 1]?.();
				const page = await list(...args);
				pages.push(page.length);
				return page;
			},
		);
		return pages;
	};

	const deleteWithChange = async (name: string): Promise<void> => {
		const { icalData } = await storedAs(name);
		await changeInRemit(name, icalData, { kind: CalendarChangeKind.Delete });
		await deleteInRemit(name);
	};

	it("takes out exactly what the provider no longer has", async (t) => {
		const gone = names.filter((_, index) => index % 3 === 0);
		for (const name of gone) provider.forget(name);
		const pages = watchPages(t);

		await run(job());

		assert.deepEqual(pages, [200, 200, 50]);
		assert.deepEqual(
			await summaries(),
			names.filter((name) => !gone.includes(name)).sort(),
		);
		assert.notEqual((await row()).syncCursor, "");
	});

	it("keeps what a person made or sent between two pages", async (t) => {
		const [sent = "", made = ""] = Array.from(
			{ length: 100 },
			(_, index) => `mine-${index}`,
		).filter((name) => idOf(name) > idOf(names[199] ?? ""));
		await changeInRemit(sent, planning(sent, `SUMMARY:${sent}`));
		watchPages(t, async () => {
			provider.put(sent, planning(sent, `SUMMARY:${sent}`));
			await settle(sent);
			await changeInRemit(made, planning(made, `SUMMARY:${made}`));
		});

		await run(job());

		assert.deepEqual(await summaries(), [...names, sent, made].sort());
	});

	for (const [how, ...writes] of [
		[
			"written",
			async (name: string) => {
				await changeInRemit(name, (await storedAs(name)).icalData);
				await settle(name);
			},
		],
		["deleted for a while", deleteWithChange],
		["deleted and brought back", deleteWithChange, settle],
	] as const) {
		it(`reads an event again that was ${how} between two pages`, async (t) => {
			// Both are on the second page of three.
			const [gone = "", daily = ""] = names.slice(300, 302);
			provider.put(daily, planning(daily, DAILY, `SUMMARY:${daily}`));
			provider.put(
				daily,
				dateOf(daily, DAY_2, "DTSTART:20260902T140000Z", "SUMMARY:Later"),
				DAY_2,
			);
			await run(job());
			provider.forget(daily, DAY_2);
			provider.forget(gone);
			provider.expireCursors();
			watchPages(
				t,
				...writes.map((write) => async () => {
					for (const name of [gone, daily]) await write(name);
				}),
			);

			await run(job());
			assert.deepEqual(readsInFull().slice(-2), [true, true]);
			for (const name of [gone, daily]) {
				if (await changeOf(name)) await settle(name);
			}
			await run(job());

			assert.notEqual((await row()).syncCursor, "");
			assert.ok(!(await summaries()).includes(gone));
			assert.ok((await shown()).includes(`2026-09-02T09:00 ${daily}`));
		});
	}

	it("stops once a newer read has overtaken it", async () => {
		let handedOver = 0;
		let isAlone = true;
		provider.afterPart = async (count) => {
			handedOver = count;
			if (count !== 150 || !isAlone) return;
			isAlone = false;
			await run(job());
		};

		await assert.rejects(run(job()), CalendarOvertakenError);

		assert.equal(handedOver, 200);
		assert.notEqual((await row()).syncCursor, "");
		assert.deepEqual(await summaries(), [...names].sort());
	});

	it("goes on to the end while a read behind it stops", async () => {
		const behind = new MadeUpProvider();
		for (const name of names) {
			for (const one of [provider, behind]) {
				one.put(name, planning(name, `SUMMARY:New ${name}`));
			}
		}
		const started = Promise.withResolvers<void>();
		const overtaken = Promise.withResolvers<void>();
		let handedOver = 0;
		behind.afterPart = async (count) => {
			handedOver = count;
			if (count !== 50) return;
			started.resolve();
			await overtaken.promise;
		};
		let look = Promise.resolve();
		provider.afterPart = async (count) => {
			if (count === 150) {
				look = run(job(), contextFor({}, behind.listed()));
				await started.promise;
			}
			if (count === 250) {
				overtaken.resolve();
				await assert.rejects(look, CalendarOvertakenError);
			}
		};

		await run(job());

		assert.equal(handedOver, 100);
		assert.notEqual((await row()).syncCursor, "");
		assert.deepEqual(
			await summaries(),
			names.map((name) => `New ${name}`).sort(),
		);
	});

	/** Runs once the read has handled the first events, and before the first page. */
	const whileAnswering = (write: () => Promise<void>): void => {
		provider.beforeDone = () => {
			provider.beforeDone = () => {};
			return write();
		};
	};

	/**
	 * The first change leaves the text of the event as the read stored it. The
	 * delete is taken back once the read is over, because its job can't be queued.
	 */
	for (const [how, title, send] of [
		["waits to be sent", "event-0", async () => {}],
		["was sent", "Mine", settle],
		["deletes it for a while", "event-0", deleteWithChange],
	] as const) {
		it(`reads a series again whose change ${how} after its part was read`, async () => {
			const name = "event-0";
			const later = dateOf(name, DAY_2, `DTSTART:${stampOf(DAY_3)}`);
			provider.put(name, planning(name, DAILY, `SUMMARY:${name}`));
			provider.put(name, later, DAY_2);
			await run(job());
			provider.forget(name, DAY_2);
			provider.expireCursors();
			whileAnswering(async () => {
				const { icalData } = await storedAs(name);
				const mine = icalData.replace(`SUMMARY:${name}`, `SUMMARY:${title}`);
				await changeInRemit(name, mine);
				await send(name);
			});

			await run(job());
			assert.deepEqual(readsInFull().slice(-2), [true, true]);
			if (await changeOf(name)) await settle(name);
			await run(job());

			assert.notEqual((await row()).syncCursor, "");
			assert.ok((await shown()).includes(`2026-09-02T09:00 ${name}`));
		});
	}

	for (const kind of Object.values(CalendarChangeKind)) {
		it(`reads again after a ${kind} of an event that the provider no longer has`, async () => {
			const name = "event-0";
			provider.forget(name);
			whileAnswering(async () => {
				await changeInRemit(name, planning(name, "SUMMARY:Mine"), { kind });
				if (kind === CalendarChangeKind.Delete) await deleteInRemit(name);
			});

			await run(job());

			assert.equal((await row()).syncCursor, "");
			assert.equal((await changeOf(name))?.kind, kind);
		});
	}
});

describe("a series", () => {
	beforeEach(async () => {
		provider.put("daily", planning("daily", DAILY, "SUMMARY:Daily"));
		provider.put(
			"daily",
			dateOf("daily", DAY_2, "DTSTART:20260902T140000Z", "SUMMARY:Later"),
			DAY_2,
		);
		await run(job());
		provider.cancel("daily", dateOf("daily", DAY_3), DAY_3);
		await run(job());
	});

	it("keeps a changed date changed and a cancelled date away after it changed", async () => {
		assert.deepEqual(await shown(), [
			"2026-09-01T09:00 Daily",
			"2026-09-02T14:00 Later",
		]);
		const reads = provider.reads.length;

		provider.put("daily", planning("daily", DAILY, "SUMMARY:Renamed"));
		await run(job());

		assert.deepEqual(await shown(), [
			"2026-09-01T09:00 Renamed",
			"2026-09-02T14:00 Later",
		]);
		assert.equal(provider.reads.length, reads + 1);
	});

	it("is read with its whole calendar once it moved", async () => {
		provider.forget("daily", DAY_2);
		provider.forget("daily", DAY_3);
		provider.put(
			"daily",
			event(
				"daily",
				"DTSTART:20260901T100000Z",
				"DURATION:PT1H",
				DAILY,
				"SUMMARY:Daily",
			),
		);

		await run(job());

		assert.deepEqual(await shown(), [
			"2026-09-01T10:00 Daily",
			"2026-09-02T10:00 Daily",
			"2026-09-03T10:00 Daily",
		]);
		assert.deepEqual(readsInFull().slice(-2), [true, false]);
	});

	it("keeps its dates when a read of the whole calendar can't read it", async () => {
		const before = await shown();
		provider.garble("daily");
		// The part that can't be read doesn't say which date it is.
		provider.forget("daily", DAY_2);
		provider.expireCursors();

		await run(job());

		assert.deepEqual(await shown(), before);
	});

	it("shows a cancelled date again once the provider has it back", async () => {
		provider.put(
			"daily",
			dateOf("daily", DAY_3, ...at(DAY_3), "SUMMARY:Back"),
			DAY_3,
		);

		await run(job());

		assert.ok((await shown()).includes("2026-09-03T09:00 Back"));
	});
});

describe("a person's change that waits", () => {
	const MINE = planning("event", "SUMMARY:Mine");

	beforeEach(async () => {
		provider.put("event", planning("event", "SUMMARY:Planning"));
		await run(job());
	});

	it("goes out with the next read when its job got lost, and isn't overwritten", async () => {
		await changeInRemit("event", MINE);
		provider.put("event", planning("event", "SUMMARY:Theirs"));
		provider.put("other", planning("other", "SUMMARY:Other"));
		const { syncCursor } = await row();

		await run(job());

		const [push, ...more] = queuedOf("PUSH_CALENDAR_CHANGE");
		assert.deepEqual(more, []);
		assert.equal(push?.body.changeId, "change-1");
		assert.deepEqual(await summaries(), ["Mine", "Other"]);
		assert.equal((await row()).syncCursor, syncCursor);
	});

	it("survives a read of the whole calendar that doesn't list its event", async () => {
		await changeInRemit("event", MINE);
		await changeInRemit("new", planning("new", "SUMMARY:New"), {
			baseIcalData: "",
		});
		provider.forget("event");
		provider.expireCursors();

		await run(job());

		assert.deepEqual(await summaries(), ["Mine", "New"]);
	});

	it("isn't taken out by a read of the whole calendar that began before it landed", async () => {
		provider.expireCursors();
		provider.beforeDone = async () => {
			await changeInRemit("new", planning("new", "SUMMARY:New"));
			await settle("new");
		};

		await run(job());

		assert.deepEqual(await summaries(), ["New", "Planning"]);
	});

	const GUEST = "ATTENDEE;PARTSTAT=ACCEPTED:mailto:guest@example.org";
	for (const [moment, during] of [
		["before the push landed", false],
		["while the push landed", true],
	] as const) {
		it(`lets a guest arrive who was added ${moment}`, async () => {
			await changeInRemit("event", MINE);
			provider.put("event", planning("event", "SUMMARY:Planning", GUEST));
			const land = () => settle("event");
			if (during) provider.beforeDone = land;
			await run(job());
			provider.beforeDone = () => {};
			if (!during) await land();
			assert.ok(!(await storedAs("event")).icalData.includes("guest@"));

			// The push started from Google's own copy, so the guest is in it.
			await run(job());

			assert.ok((await storedAs("event")).icalData.includes("guest@"));
		});
	}

	for (const state of [
		CalendarChangeState.Conflict,
		CalendarChangeState.Refused,
	]) {
		it(`stays beside the provider's version when it is ${state}`, async () => {
			await changeInRemit("event", MINE, { state });
			provider.put("event", planning("event", "SUMMARY:Theirs"));

			await run(job());

			assert.deepEqual(await summaries(), ["Theirs"]);
			assert.equal((await changeOf("event"))?.icalData, MINE);
			assert.deepEqual(queuedOf("PUSH_CALENDAR_CHANGE"), []);
		});
	}

	const DELETED = {
		kind: CalendarChangeKind.Delete,
		state: CalendarChangeState.Refused,
	};
	const deletions = [
		["the changes", () => provider.cancel("event")],
		[
			"the whole calendar",
			() => {
				provider.forget("event");
				provider.expireCursors();
			},
		],
	] as const;

	for (const [read, deleteThere] of deletions) {
		it(`keeps the person's version of an event that the provider deleted, until it is back, with a read of ${read}`, async () => {
			await changeInRemit("event", MINE, {
				state: CalendarChangeState.Conflict,
			});
			deleteThere();
			await run(job());

			assert.deepEqual(await summaries(), ["Mine"]);
			assert.equal((await changeOf("event"))?.baseIcalData, "");

			const back = planning("event", "SUMMARY:Back");
			provider.put("event", back);
			await run(job());

			assert.deepEqual(await summaries(), ["Back"]);
			assert.equal((await changeOf("event"))?.baseIcalData, back);
		});

		it(`is done when both deleted the event, with a read of ${read}`, async () => {
			await changeInRemit("event", MINE, DELETED);
			await deleteInRemit("event");
			deleteThere();

			await run(job());

			assert.deepEqual(await summaries(), []);
			assert.equal(await changeOf("event"), null);
		});

		it(`is done when the provider deleted an event that it kept from a delete, with a read of ${read}`, async () => {
			await changeInRemit("event", MINE, DELETED);
			deleteThere();

			await run(job());

			assert.deepEqual(await summaries(), []);
			assert.equal(await changeOf("event"), null);
		});
	}

	it("keeps a delete that waits while the provider has its event, also when it can't be read", async () => {
		await changeInRemit("event", MINE, DELETED);
		await deleteInRemit("event");
		provider.garble("event");
		provider.expireCursors();
		await run(job());

		assert.ok(await changeOf("event"));

		provider.put("event", planning("event", "SUMMARY:Planning"));
		await run(job());

		assert.deepEqual(await summaries(), ["Planning"]);
		assert.ok(await changeOf("event"));
	});

	it("doesn't keep a changed date that the provider no longer has", async () => {
		const series = planning("event", DAILY, "SUMMARY:Daily");
		provider.put("event", series);
		provider.put(
			"event",
			dateOf("event", DAY_2, "DTSTART:20260902T140000Z", "SUMMARY:Later"),
			DAY_2,
		);
		await run(job());
		await changeInRemit("event", (await storedAs("event")).icalData, {
			state: CalendarChangeState.Refused,
		});
		provider.forget("event", DAY_2);
		provider.expireCursors();

		await run(job());

		assert.ok((await shown()).includes("2026-09-02T09:00 Daily"));
		assert.ok(await changeOf("event"));
	});

	it("doesn't bring an event back whose delete landed while the provider answered", async () => {
		await changeInRemit("event", MINE, { kind: CalendarChangeKind.Delete });
		await deleteInRemit("event");
		provider.put("event", planning("event", "SUMMARY:Theirs"));
		provider.beforeDone = () =>
			w.client.calendarStore
				.commit([
					{
						kind: "DeleteChange",
						accountConfigId: w.account.accountConfigId,
						calendarObjectId: deriveCalendarObjectId(
							calendar.calendarId,
							"event",
						),
					},
				])
				.then(() => {});

		await run(job());

		assert.deepEqual(await summaries(), []);
	});
});

describe("the list of calendars", () => {
	const listed = (
		calendarId: string,
		settings: Partial<RemoteCalendar> = {},
	): RemoteCalendar => ({
		calendarId,
		name: "Team",
		color: "#aabbcc",
		timezone: "Europe/Amsterdam",
		readOnly: false,
		selected: true,
		...settings,
	});

	/** The provider with another answer to who asks for its list. */
	const listing = (listCalendars: () => Promise<RemoteCalendar[]>) => {
		const other = provider.listed();
		assert.ok(other.provider.calendar);
		other.provider.calendar.listCalendars = listCalendars;
		return other;
	};

	it("connects new calendars, and queues a first read of each that is on", async () => {
		await run(job());
		provider.list = [
			listed(TEAM, { name: "Renamed at the provider" }),
			listed("family", { name: "Family", readOnly: true }),
			listed("holidays", { name: "", selected: false }),
		];
		const requestedAt = Date.now();

		await run(job({}, requestedAt));
		await run(job({}, requestedAt));

		const held = await calendars();
		assert.deepEqual(
			held
				.map((one) => [
					one.displayName,
					one.color,
					one.readOnly,
					one.subscriptionEnabled,
				])
				.sort(),
			[
				["Family", "Cal2", true, true],
				["Team", "Cal2", false, true],
				["holidays", "Cal3", false, false],
			],
		);
		const family = held.find((one) => one.remoteCalendarId === "family");
		assert.deepEqual(
			new Set(
				queuedOf("SYNC_CALENDAR").map(({ body }) =>
					[body.calendarId, body.timestamp].join(" "),
				),
			),
			new Set([`${family?.calendarId} ${requestedAt}`]),
		);
	});

	it("reads a calendar in full once its time zone changed", async () => {
		const holiday = event("day", "DTSTART;VALUE=DATE:20260901", "SUMMARY:Off");
		provider.put("day", holiday);
		await run(job());
		provider.list = [listed(TEAM, { timezone: "Asia/Tokyo", readOnly: true })];

		await run(job({}));
		const { timezone, readOnly } = await row();
		assert.deepEqual(
			queuedOf("SYNC_CALENDAR").map(({ body }) => body.calendarId),
			[calendar.calendarId],
		);
		await run(job());

		assert.deepEqual([timezone, readOnly], ["Asia/Tokyo", true]);
		assert.deepEqual(readsInFull().slice(-2), [true, false]);
		assert.deepEqual(await shown(), ["2026-08-31T15:00 Off"]);
	});

	it("takes a calendar away that is gone, unless a change waits in it", async () => {
		await run(job());
		await changeInRemit("event", planning("event", "SUMMARY:Mine"));
		await connect({ remoteCalendarId: "gone", subscriptionEnabled: false });

		await run(job({}));

		assert.deepEqual(
			(await calendars()).map((one) => one.remoteCalendarId),
			[TEAM],
		);
	});

	it("queues nothing when the list can't be read", async () => {
		const failing = listing(async () => {
			throw new Error("the list is down");
		});

		await assert.rejects(
			run(job({}), contextFor({}, failing)),
			/the list is down/,
		);

		assert.deepEqual(w.queued(), []);
	});

	it("keeps a calendar that a newer list connected meanwhile", async () => {
		const older = listing(async () => {
			provider.list = [listed(TEAM), listed("family")];
			await run(job({}));
			return [listed(TEAM)];
		});

		await run(job({}), contextFor({}, older));

		assert.deepEqual(
			(await calendars()).map((one) => one.remoteCalendarId).sort(),
			["family", TEAM].sort(),
		);
	});
});

describe("the reports of changes at a provider", () => {
	const DAY_MS = 86_400_000;
	const clientAt = (origin: string) => ({
		clientId: "client",
		clientSecret: "secret",
		redirectUri: `${origin}/api/accounts/oauth/${PROVIDER}/callback`,
		services: [AccountService.Calendar],
	});

	beforeEach(() => {
		provider.client = clientAt("https://remit.example");
	});

	it("are asked for before a read, and again once less than three days are left", async () => {
		const month = Date.now() + 30 * DAY_MS;
		provider.watch = () => ({ until: month });
		const { calendarId, accountConfigId } = calendar;
		const leave = (left: number) =>
			w.client.calendarCollection.update(accountConfigId, calendarId, {
				watchedUntil: Date.now() + left,
			});

		await run(job());
		assert.equal((await row()).watchedUntil, month);
		await run(job());
		await leave(3 * DAY_MS + 60_000);
		await run(job());
		assert.equal(provider.watches.length, 1);
		await leave(3 * DAY_MS - 60_000);
		await run(job());

		assert.equal((await row()).watchedUntil, month);
		assert.deepEqual(
			provider.watches.map((asked) => [
				asked.calendarId,
				asked.address,
				asked.after,
			]),
			[0, 4].map((after) => [
				TEAM,
				`https://remit.example/api/calendar-notifications/${PROVIDER}`,
				after,
			]),
		);
	});

	for (const [refusal, watch] of [
		["has none for the calendar", () => null],
		[
			"fails",
			() => {
				throw new Error("the provider is down");
			},
		],
	] as const) {
		it(`stop no read when the provider ${refusal}, and the next read asks again`, async () => {
			provider.watch = watch;
			provider.put("event", planning("event", "SUMMARY:Planning"));

			await run(job());
			await run(job());

			assert.deepEqual(await summaries(), ["Planning"]);
			assert.equal((await row()).subscriptionError, "");
			assert.equal((await row()).watchedUntil, 0);
			assert.equal(provider.watches.length, 2);
		});
	}

	it("are not asked for by a host without https, or for a calendar that is off", async () => {
		provider.client = clientAt("http://remit.example");
		await run(job());
		provider.client = clientAt("https://remit.example");
		const { accountConfigId, calendarId } = calendar;
		await w.client.calendarCollection.update(accountConfigId, calendarId, {
			subscriptionEnabled: false,
		});
		await run(job());

		assert.equal(provider.reads.length, 2);
		assert.deepEqual(provider.watches, []);
	});

	it("are asked for again after a new sign-in, also one that comes in while a job asks", async () => {
		const month = Date.now() + 30 * DAY_MS;
		const signInAgain = async (token: string) => {
			const { account } = w.client;
			return account.updateAsRead(await account.get(w.account.accountId), {
				oauthRefreshTokenHash: await encryptRefreshToken(
					token,
					w.client.secrets,
				),
			});
		};
		provider.watch = () => ({ until: month });
		await run(job());
		const before = await w.client.account.get(w.account.accountId);
		await signInAgain("second");
		assert.equal((await row()).watchedUntil, 0);

		provider.watch = async () => {
			await signInAgain("third");
			return { until: month };
		};
		await assert.rejects(run(job()), CalendarOvertakenError);
		assert.equal((await row()).watchedUntil, 0);

		provider.watch = () => ({ until: month });
		await run(job());
		assert.equal((await row()).watchedUntil, month);
		assert.equal(
			new Set(provider.watches.map(({ requestId }) => requestId)).size,
			3,
		);

		// A sign-in that is too late changes nothing, so the reports still count.
		await assert.rejects(w.client.account.updateAsRead(before, {}));
		assert.equal((await row()).watchedUntil, month);
	});

	it("start one read for each change at the stand-in for Google", async (t) => {
		const google = await startFakeGoogle();
		t.after(() => google.close());
		const email = "ada@example.com";
		const own = { account: email };
		await google.addAccount({ email, timeZone: "Europe/Amsterdam" });
		const accessToken = await google.accessToken(email);
		const listed = googleProvider({
			client: {
				...clientAt(""),
				redirectUri: "https://remit.example/api/accounts/oauth/google/callback",
			},
			overrides: { calendarApi: `${google.origin}/calendar/v3` },
		});
		const getAccessToken = async () => ({
			accessToken,
			expiresAt: 0,
			grantedScopes: [],
		});
		const ctx = contextFor({ oauth: { getAccessToken } }, listed);
		await w.client.account.update(w.account.accountId, { provider: "google" });
		calendar = await connect({ remoteCalendarId: email });

		const providers = async () => [listed];
		const { handleFetch } = serveApi({ handlers: {}, publicHandlers });
		const server = createServer(async (request, response) => {
			const { status } = await handleFetch(
				new Request(
					`https://remit.example${request.url?.replace(/^\/api/, "")}`,
					{
						method: request.method,
						headers: request.headers as Record<string, string>,
					},
				),
				{
					config: { providers, corsAllowedOrigins: [] } as unknown as ApiConfig,
					client: async () => ({ ...w.client, providers }),
					identity: async () => ({ kind: "anonymous" }),
					operator: async () => false,
					peopleDirectory: async () => null,
					connectedApps: async () => null,
				},
				"report",
			);
			response.writeHead(status).end();
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		t.after(() => server.close());
		const { port } = server.address() as AddressInfo;
		await google.routeReports(
			"https://remit.example",
			`http://127.0.0.1:${port}`,
		);
		/** What came of each report, once all have their answer. */
		const reported = async () => {
			for (;;) {
				const reports = await google.reports();
				if (reports.every(({ outcome }) => outcome !== "Sending")) {
					return reports.map(({ state, outcome }) => [state, outcome]);
				}
				await setTimeout(5);
			}
		};
		const add = (summary: string) =>
			google.addEvent(own, {
				summary,
				start: { dateTime: DAY_1 },
				end: { dateTime: DAY_2 },
			});
		const runQueued = async (count: number) => {
			const jobs = queuedOf("SYNC_CALENDAR").splice(0);
			assert.equal(jobs.length, count);
			w.queue.sent.length = 0;
			for (const { body } of jobs) {
				await run(body as unknown as SyncCalendarEvent, ctx);
			}
		};

		// Of two jobs at once, the slower one fails and runs again.
		const both = await Promise.allSettled([run(job(), ctx), run(job(), ctx)]);
		assert.ok(both.some(({ status }) => status === "fulfilled"));
		assert.deepEqual(await reported(), [["sync", 204]]);
		await runQueued(0);

		await add("Heard");
		assert.deepEqual((await reported()).slice(1), [["exists", 204]]);
		await runQueued(1);
		assert.deepEqual(await summaries(), ["Heard"]);

		await google.loseNextReport();
		await add("Lost");
		await reported();
		await runQueued(0);
		await add("Next");
		await reported();
		await runQueued(1);
		assert.deepEqual(await summaries(), ["Heard", "Lost", "Next"]);

		await w.client.calendarCollection.update(
			calendar.accountConfigId,
			calendar.calendarId,
			{ subscriptionEnabled: false },
		);
		await add("Off");
		assert.deepEqual((await reported()).at(-1), ["exists", 204]);
		await runQueued(0);

		const writes = (await google.requests()).filter(
			({ method }) => method !== "GET",
		);
		assert.ok(writes.every(({ path }) => path.endsWith("/events/watch")));
	});
});

it("brings Google's calendar in from its stand-in, and writes nothing there", async (t) => {
	const google = await startFakeGoogle();
	t.after(() => google.close());
	const account = "ada@example.com";
	await google.addAccount({ email: account, timeZone: "Europe/Amsterdam" });
	const own = { account };
	const { id } = await google.addEvent(own, {
		summary: "Standup",
		start: { dateTime: "2026-09-01T09:00:00Z", timeZone: "Europe/Amsterdam" },
		end: { dateTime: "2026-09-01T09:15:00Z", timeZone: "Europe/Amsterdam" },
		recurrence: ["RRULE:FREQ=DAILY;COUNT=3"],
	});
	const accessToken = await google.accessToken(account);
	const ctx = contextFor(
		{
			oauth: {
				getAccessToken: async () => ({
					accessToken,
					expiresAt: 0,
					grantedScopes: [],
				}),
			},
		},
		googleProvider({
			overrides: { calendarApi: `${google.origin}/calendar/v3` },
		}),
	);
	await w.client.account.update(w.account.accountId, { provider: "google" });

	await run(job({}), ctx);
	const [connected] = await calendars();
	assert.ok(connected);
	calendar = connected;
	await run(job(), ctx);
	await google.deleteEvent(own, `${id}_20260902T090000Z`);
	await run(job(), ctx);
	await google.changeEvent(own, id, { summary: "Daily standup" });
	await run(job(), ctx);

	assert.deepEqual(await shown(), [
		"2026-09-01T09:00 Daily standup",
		"2026-09-03T09:00 Daily standup",
	]);
	assert.equal((await storedAs(id)).resourceName, id);
	const requests = await google.requests();
	assert.ok(requests.every(({ method }) => method === "GET"));
});
