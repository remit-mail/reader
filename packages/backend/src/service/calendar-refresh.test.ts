import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { refreshCalendarSubscription } from "@remit/calendar-service";
import type {
	CalendarCollectionItem,
	CalendarRefreshEvent,
	CreateAccountInput,
} from "@remit/data-ports";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import {
	failingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import {
	AccountAuthType,
	AccountService,
	CalendarSource,
	ConnectionState,
} from "@remit/domain-enums";
import { createJsonLogger } from "@remit/logger";
import { madeUpProvider } from "@remit/mail-oauth-service/test-helpers/made-up-provider";
import { createCalendarSqliteClient } from "../handlers/calendar-sqlite-fixture.js";
import { publicFetch } from "../public-fetch.js";
import {
	type CalendarSignIn,
	requestCalendarRefresh,
	runCalendarRefresh,
} from "./calendar-refresh.js";
import type { RemitClient } from "./data-client.js";

const SECRET = "private-feedfacecafe";

const FEED = `${[
	"BEGIN:VCALENDAR",
	"VERSION:2.0",
	"PRODID:-//Example//Published Calendar//EN",
	"BEGIN:VEVENT",
	"UID:ferry@calendar.example",
	"DTSTAMP:20260901T000000Z",
	"DTSTART:20260908T070000Z",
	"DTEND:20260908T080000Z",
	"SUMMARY:Ferry crossing",
	"END:VEVENT",
	"END:VCALENDAR",
].join("\r\n")}\r\n`;

const lines: string[] = [];
const log = createJsonLogger({ write: (line) => lines.push(line) });

let client: RemitClient;
let cleanup: () => void;

before(async () => {
	const calendar = {} as CalendarSignIn["calendar"];
	({ client, cleanup } = await createCalendarSqliteClient(async () => [
		{ provider: madeUpProvider({ key: "mail-only" }) },
		{ provider: madeUpProvider({ calendar }) },
	]));
});
after(() => cleanup());

const subscribe = async (
	accountConfigId: string,
	urlSegment: string,
	enabled = true,
): Promise<CalendarCollectionItem> => {
	await ensureAccountConfig(client.accountConfig, accountConfigId);
	return client.calendarCollection.create({
		accountConfigId,
		urlSegment,
		displayName: urlSegment,
		source: CalendarSource.Subscribed,
		subscriptionUrl: `https://calendar.example/${accountConfigId}/${urlSegment}/${SECRET}.ics`,
		subscriptionEnabled: enabled,
	});
};

const lookBy = (accountConfigId: string): CalendarRefreshEvent => ({
	type: "CalendarRefresh",
	accountConfigId,
	requestedAt: Date.now(),
});

const stored = ({ accountConfigId, calendarId }: CalendarCollectionItem) =>
	client.calendarCollection.get(accountConfigId, calendarId);

const summariesOf = async ({ calendarId }: CalendarCollectionItem) =>
	(await client.calendarObject.listByCalendar(calendarId)).map(
		({ summary }) => summary,
	);

describe("requestCalendarRefresh", () => {
	const requested = async (accountConfigId: string) => {
		const accountFanout = recordingQueue();
		const calendar = recordingQueue();
		await requestCalendarRefresh(
			{ ...client, queues: { accountFanout, calendar } },
			accountConfigId,
			1_000,
		);
		return [...accountFanout.sent, ...calendar.sent].map(({ body }) => body);
	};

	it("queues one read for a person however many calendars they subscribe to", async () => {
		await subscribe("two", "harbour");
		await subscribe("two", "locks");

		assert.deepEqual(await requested("two"), [
			{ type: "CalendarRefresh", accountConfigId: "two", requestedAt: 1_000 },
		]);
	});

	it("queues nothing for a person whose subscriptions are all paused", async () => {
		await subscribe("paused", "harbour", false);

		assert.deepEqual(await requested("paused"), []);
	});

	it("queues a read of the list of each account to look at, and beside it of each calendar that is on and was read before", async () => {
		const accountConfigId = "connected";
		await client.accountConfig.create({ accountConfigId, userId: "connected" });
		const connect = async (
			calendars: Record<string, boolean>,
			settings: Partial<CreateAccountInput> = {},
		) => {
			const { accountId } = await client.account.create({
				accountConfigId,
				username: "reader@example.com",
				email: "reader@example.com",
				authType: AccountAuthType.Oauth,
				provider: "example",
				oauthRefreshTokenHash: "refresh",
				syncedServices: [AccountService.Calendar],
				imapHost: "imap.example.com",
				imapPort: 993,
				imapTls: true,
				imapStartTls: false,
				isActive: true,
				connectionState: ConnectionState.Authenticated,
				...settings,
			});
			for (const [name, subscriptionEnabled] of Object.entries(calendars)) {
				await client.calendarStore.commit([
					{
						kind: "ConnectCalendar",
						calendar: {
							accountConfigId,
							accountId,
							remoteCalendarId: `${name}@example.com`,
							remoteAddress: `${name}@example.com`,
							displayName: name,
							color: "Cal1",
							timezone: "Europe/Amsterdam",
							readOnly: false,
							subscriptionEnabled,
						},
					},
				]);
			}
			return accountId;
		};
		const accountId = await connect({ team: true, family: true, old: false });
		await connect({ paused: false });
		// The read right after its sign-in got lost.
		const unread = await connect({});
		await connect({}, { syncedServices: [AccountService.Mail] });
		await connect({}, { oauthRefreshTokenHash: undefined });
		await connect({}, { provider: "mail-only" });

		const held =
			await client.calendarCollection.listByAccountConfig(accountConfigId);
		const readBefore = held.filter(({ displayName }) =>
			["team", "old"].includes(displayName),
		);
		for (const { calendarId } of readBefore) {
			await client.calendarCollection.update(accountConfigId, calendarId, {
				syncCursor: "cursor",
			});
		}
		const team = held.find(({ displayName }) => displayName === "team");
		assert.ok(team);

		const events = await requested(accountConfigId);

		const read = { type: "SYNC_CALENDAR", accountConfigId, timestamp: 1_000 };
		assert.deepEqual(
			new Set(events.map(({ eventId: _, ...event }) => event)),
			new Set([
				{ ...read, accountId },
				{ ...read, accountId, calendarId: team.calendarId },
				{ ...read, accountId: unread },
			]),
		);

		const isDown = new Error("the queue is down");
		await assert.rejects(
			requestCalendarRefresh(
				{
					...client,
					queues: {
						accountFanout: recordingQueue(),
						calendar: failingQueue(isDown),
					},
				},
				accountConfigId,
				1_000,
			),
			isDown,
		);
	});
});

describe("runCalendarRefresh", () => {
	it("stores a change while the feeds asked before it hang, and never logs an address", {
		timeout: 10_000,
	}, async ({ signal }) => {
		const hanging = await subscribe("reader", "a-hanging");
		for (const segment of ["b-hanging", "c-hanging", "d-hanging"]) {
			await subscribe("reader", segment);
		}
		const changed = await subscribe("reader", "e-changed");
		const paused = await subscribe("reader", "paused", false);
		const neighbour = await subscribe("neighbour", "harbour");
		const cutOff = Promise.withResolvers<Response>();
		const asked: string[] = [];

		const run = runCalendarRefresh(client, lookBy("reader"), log, {
			fetcher: async (url) => {
				asked.push(url);
				if (url.includes("-hanging")) return cutOff.promise;
				return new Response(FEED);
			},
		});
		while ((await stored(changed)).subscriptionFetchedAt === 0) {
			signal.throwIfAborted();
			await new Promise(setImmediate);
		}

		assert.deepEqual(await summariesOf(changed), ["Ferry crossing"]);
		assert.equal((await stored(hanging)).subscriptionCheckedAt, 0);

		cutOff.reject(new TypeError(`cannot load ${hanging.subscriptionUrl}`));
		await run;

		assert.notEqual((await stored(hanging)).subscriptionError, "");
		assert.equal(asked.length, 5);
		for (const { calendarId } of [paused, neighbour]) {
			assert.deepEqual(
				await client.calendarObject.listByCalendar(calendarId),
				[],
			);
		}
		assert.ok(lines.some((line) => line.includes(hanging.calendarId)));
		assert.ok(!lines.some((line) => line.includes(SECRET)));
	});

	it("downloads no more feeds before their turn than the host says, and stores them all", async () => {
		const mostWaiting = async (readsAtOnce?: number): Promise<number> => {
			const person = `busy-${readsAtOnce}`;
			const calendars = await Promise.all(
				["a", "b", "c", "d", "e", "f", "g", "h"].map((segment) =>
					subscribe(person, segment),
				),
			);
			const downloaded = new Set<string>();
			let most = 0;
			const { calendarStore } = client;
			await runCalendarRefresh(
				{
					...client,
					calendarStore: {
						repos: calendarStore.repos,
						commit: async (writes) => {
							const text = JSON.stringify(writes);
							for (const { calendarId, subscriptionUrl } of calendars) {
								if (text.includes(calendarId)) {
									downloaded.delete(subscriptionUrl);
								}
							}
							most = Math.max(most, downloaded.size);
							await nextTurn();
							return calendarStore.commit(writes);
						},
					},
				},
				lookBy(person),
				log,
				{
					readsAtOnce,
					fetcher: async (url) =>
						new Response(
							new ReadableStream(
								{
									pull: (body) => {
										downloaded.add(url);
										body.enqueue(new TextEncoder().encode(FEED));
										body.close();
									},
								},
								{ highWaterMark: 0 },
							),
						),
				},
			);
			for (const calendar of calendars) {
				assert.deepEqual(await summariesOf(calendar), ["Ferry crossing"]);
			}
			return most;
		};

		assert.equal(await mostWaiting(1), 1);
		assert.equal(await mostWaiting(), 4);
	});

	it("stores the other feeds while those it downloads stop halfway", {
		timeout: 10_000,
	}, async ({ signal }) => {
		for (const segment of ["a-halfway", "b-halfway"]) {
			await subscribe("stuck", segment);
		}
		const whole = [
			await subscribe("stuck", "c"),
			await subscribe("stuck", "d"),
		];
		const cutOff = new AbortController();

		const run = runCalendarRefresh(client, lookBy("stuck"), log, {
			readsAtOnce: 2,
			fetcher: async (url) =>
				url.includes("-halfway")
					? new Response(
							new ReadableStream({
								start: (body) => {
									body.enqueue(new TextEncoder().encode(FEED.slice(0, 40)));
									cutOff.signal.addEventListener("abort", () =>
										body.error(new TypeError("terminated")),
									);
								},
							}),
						)
					: new Response(FEED),
		});
		for (const calendar of whole) {
			while ((await stored(calendar)).subscriptionFetchedAt === 0) {
				signal.throwIfAborted();
				await nextTurn();
			}
		}
		cutOff.abort();
		await run;

		for (const calendar of whole) {
			assert.deepEqual(await summariesOf(calendar), ["Ferry crossing"]);
		}
	});

	it("stores one calendar after the other", async () => {
		for (const segment of ["a", "b", "c"]) await subscribe("in-turn", segment);
		let open = 0;
		let most = 0;
		const { calendarStore } = client;

		await runCalendarRefresh(
			{
				...client,
				calendarStore: {
					repos: calendarStore.repos,
					commit: async (writes) => {
						open += 1;
						most = Math.max(most, open);
						await nextTurn();
						open -= 1;
						return calendarStore.commit(writes);
					},
				},
			},
			lookBy("in-turn"),
			log,
			{ fetcher: async () => new Response(FEED) },
		);

		assert.equal(most, 1);
	});

	it("fails when an earlier read stores in the meantime, and reads again on the next delivery", async () => {
		const calendar = await subscribe("meeting", "harbour");
		const look = lookBy("meeting");
		const changed = FEED.replace("Ferry crossing", "Ferry cancelled");

		await assert.rejects(
			runCalendarRefresh(client, look, log, {
				fetcher: async () => {
					await refreshCalendarSubscription(
						client.calendarStore,
						calendar,
						look.requestedAt - 1,
						async () => new Response(FEED),
					);
					return new Response(changed);
				},
			}),
			AggregateError,
		);
		await runCalendarRefresh(client, look, log, {
			fetcher: async () => new Response(changed),
		});

		assert.deepEqual(await summariesOf(calendar), ["Ferry cancelled"]);
		const { subscriptionCheckedAt, subscriptionError } = await stored(calendar);
		assert.ok(subscriptionCheckedAt >= look.requestedAt);
		assert.equal(subscriptionError, "");
	});

	it("leaves out a feed larger than the host takes, and says so on the calendar", async () => {
		const calendar = await subscribe("large", "harbour");

		await runCalendarRefresh(client, lookBy("large"), log, {
			fetcher: async () => new Response(FEED.padEnd(150_000)),
			maxFeedBytes: 0.1 * 1024 * 1024,
		});

		assert.deepEqual(await summariesOf(calendar), []);
		assert.equal(
			(await stored(calendar)).subscriptionError,
			"the feed is larger than 0.1 MB",
		);
	});

	it("keeps the events of a calendar whose address is refused now, and says so on it", async () => {
		const calendar = await subscribe("refused", "harbour");
		await refreshCalendarSubscription(
			client.calendarStore,
			calendar,
			1_000,
			async () => new Response(FEED),
		);

		await runCalendarRefresh(client, lookBy("refused"), log, {
			fetcher: (_url, init) => publicFetch("http://127.0.0.1/", init),
		});

		assert.deepEqual(await summariesOf(calendar), ["Ferry crossing"]);
		const { subscriptionEnabled, subscriptionError } = await stored(calendar);
		assert.equal(subscriptionEnabled, true);
		assert.equal(
			subscriptionError,
			"this address can't be used, because a subscription needs an address on the public internet",
		);
	});

	it("reads once for the looks that were queued before the read began", async () => {
		await subscribe("impatient", "harbour");
		const looks = [lookBy("impatient"), lookBy("impatient")];
		let reads = 0;
		const fetcher = async () => {
			reads += 1;
			return new Response(FEED);
		};

		for (const look of looks) {
			await runCalendarRefresh(client, look, log, { fetcher });
		}
		assert.equal(reads, 1);

		await new Promise((resolve) => setTimeout(resolve, 2));
		await runCalendarRefresh(client, lookBy("impatient"), log, { fetcher });
		assert.equal(reads, 2);
	});

	it("counts as read for a caller whose clock runs ahead", async () => {
		const calendar = await subscribe("ahead", "harbour");
		const requestedAt = Date.now() + 60_000;

		await runCalendarRefresh(client, { ...lookBy("ahead"), requestedAt }, log, {
			fetcher: async () => new Response(FEED),
		});

		assert.equal((await stored(calendar)).subscriptionCheckedAt, requestedAt);
	});

	it("fails with the database's own reason, and leaves the finished calendars out of the redelivery", async () => {
		const refused = await subscribe("unlucky", "refused");
		const working = await subscribe("unlucky", "working");
		const look = lookBy("unlucky");
		const asked: string[] = [];
		const fetcher = async (url: string) => {
			asked.push(url);
			return new Response(FEED);
		};
		const calendarStore: RemitClient["calendarStore"] = {
			repos: client.calendarStore.repos,
			commit: async (writes) => {
				if (JSON.stringify(writes).includes(refused.calendarId)) {
					throw new Error("database is locked");
				}
				return client.calendarStore.commit(writes);
			},
		};

		lines.length = 0;
		await assert.rejects(
			runCalendarRefresh({ ...client, calendarStore }, look, log, { fetcher }),
			(error: unknown) => {
				log.error({ error }, "Account fanout event processing failed");
				return error instanceof AggregateError;
			},
		);
		assert.equal(lines.length, 1);
		const [line = ""] = lines;
		assert.ok(line.includes(refused.calendarId));
		assert.ok(line.includes("database is locked"));
		assert.equal((await summariesOf(working)).length, 1);

		asked.length = 0;
		await runCalendarRefresh(client, look, log, { fetcher });
		assert.deepEqual(asked, [refused.subscriptionUrl]);
	});

	for (const [answer, response] of [
		["events", () => new Response(FEED)],
		["an error", () => new Response("gone", { status: 410 })],
	] as const) {
		it(`writes nothing when a feed answers ${answer} after its subscription was replaced or removed`, async (t) => {
			t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
			const person = `moved-${answer}`;
			const replaced = await subscribe(person, "replaced");
			const removed = await subscribe(person, "removed");

			await runCalendarRefresh(client, lookBy(person), log, {
				fetcher: async (url) => {
					const { calendarId, urlSegment } =
						url === replaced.subscriptionUrl ? replaced : removed;
					await client.calendarCollection.delete(person, calendarId);
					if (urlSegment === "replaced") {
						await client.calendarCollection.create({
							accountConfigId: person,
							urlSegment,
							displayName: "Another feed",
							source: CalendarSource.Subscribed,
							subscriptionUrl: "https://calendar.example/another.ics",
							subscriptionEnabled: true,
						});
					}
					return response();
				},
			});

			const [left, ...others] =
				await client.calendarCollection.listByAccountConfig(person);
			assert.deepEqual(others, []);
			assert.equal(left?.displayName, "Another feed");
			assert.equal(left?.subscriptionCheckedAt, 0);
			assert.equal(left?.subscriptionError, "");
			for (const calendar of [replaced, removed]) {
				assert.deepEqual(await summariesOf(calendar), []);
			}
		});
	}

	it("keeps an event it can't read out of the log, and says on the calendar that it is missing", async () => {
		const calendar = await subscribe("garbled", "harbour");

		lines.length = 0;
		await runCalendarRefresh(client, lookBy("garbled"), log, {
			fetcher: async (url) =>
				new Response(
					FEED.replace("DTEND:20260908T080000Z", `DURATION:see ${url}`),
				),
		}).catch((error: unknown) => log.error({ error }, "failed"));

		assert.deepEqual(lines, []);
		assert.equal(
			(await stored(calendar)).subscriptionError,
			"1 event in the feed could not be stored",
		);
	});
});
