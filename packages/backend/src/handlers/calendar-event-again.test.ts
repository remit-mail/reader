import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import {
	prepareCalendarObject,
	recordCalendarReply,
} from "@remit/calendar-service";
import type { CalendarObjectItem, QueueProducer } from "@remit/data-ports";
import { base36uuid, deriveAccountConfigId } from "@remit/data-ports/id";
import {
	AccountAuthType,
	AccountService,
	ConnectionState,
	OutboxMessageStatus,
} from "@remit/domain-enums";
import {
	composeSqliteRepositories,
	messageObjectsInMemory,
} from "@remit/drizzle-service";
import { openD1TestStores } from "@remit/drizzle-service/test-d1";
import {
	OutboxQueueService,
	type SendMessageEvent,
} from "@remit/mailbox-service";
import type { Context } from "openapi-backend";
import { testApiConfig } from "../config/test-config.js";
import type { RemitClient } from "../service/data-client.js";
import type { HandlerContext, OperationHandler } from "../types.js";
import {
	CalendarEventDetailOperations,
	CalendarEventOperations,
} from "./calendar-event.js";
import { createCalendarSqliteClient } from "./calendar-sqlite-fixture.js";

/**
 * A person saves an event with guests, sees an error, and tries again. However
 * far the first try came, every guest has one mail for each change in the end.
 */

const OWN = "organizer@example.com";
const ANNA = "anna@example.org";
const BEN = "ben@example.org";
const CLEO = "cleo@example.org";
const LUNCH = {
	summary: "Lunch",
	start: "2026-09-02T10:00:00Z",
	end: "2026-09-02T11:00:00Z",
};

const CANCELLED = [`Cancel ${ANNA}`, `Cancel ${BEN}`, `Cancel ${CLEO}`];

const WEEKLY = { recurrenceRule: "FREQ=WEEKLY" };

type Caller = HandlerContext<"smtp" | "calendar">;
type Answer = CalendarObjectItem & {
	statusCode?: number;
	sends: { email: string; status: string }[];
	body?: { sends: { email: string; status: string }[] };
};
type Try = () => Promise<Answer>;
type Step = "store" | "save" | "saved" | "queue";

const { createEvent, updateEvent, deleteEvent, getEvent, listEvents } = {
	createEvent:
		CalendarEventOperations.CalendarEventOperations_createCalendarEvent,
	listEvents:
		CalendarEventOperations.CalendarEventOperations_listCalendarEvents,
	updateEvent:
		CalendarEventDetailOperations.CalendarEventDetailOperations_updateCalendarEvent,
	deleteEvent:
		CalendarEventDetailOperations.CalendarEventDetailOperations_deleteCalendarEvent,
	getEvent:
		CalendarEventDetailOperations.CalendarEventDetailOperations_getCalendarEvent,
};

/** The stores of a server of one's own, and the ones on Cloudflare. */
const HOSTS: Record<
	string,
	() => Promise<{ client: RemitClient; close: () => Promise<void> }>
> = {
	SQLite: async () => {
		const { client, cleanup } = await createCalendarSqliteClient();
		return { client, close: async () => cleanup() };
	},
	Cloudflare: async () => {
		const { client, cleanup } = await createCalendarSqliteClient();
		const { stores, close } = await openD1TestStores();
		const repositories = composeSqliteRepositories(
			stores,
			messageObjectsInMemory(),
		);
		return {
			client: { ...client, ...repositories } as unknown as RemitClient,
			close: async () => {
				await close();
				cleanup();
			},
		};
	},
};

const people = (...emails: string[]) =>
	emails.map((email) => ({ email, displayName: "" }));

for (const [host, open] of Object.entries(HOSTS)) {
	describe(`trying again after an error, on ${host}`, () => {
		/** There, one of the tests about an update covers the others. */
		const isSlow = host === "Cloudflare";
		let client: RemitClient;
		let close: () => Promise<void>;
		let caller: Caller;
		let accountId: string;
		let calendarId: string;
		let jobs: SendMessageEvent[];
		let mails: string[];
		let onStep: (step: Step) => Promise<void>;
		let restart: () => void;

		before(async () => {
			({ client, close } = await open());
		});
		after(() => close());

		const ask = async (
			handler: OperationHandler<never, never>,
			request: Record<string, unknown>,
			by = caller,
		): Promise<Answer> =>
			(await (handler as unknown as OperationHandler)(
				{ request } as unknown as Context as never,
				by as never,
			)) as unknown as Answer;

		const somebody = async (): Promise<{
			by: Caller;
			calendar: string;
			account: string;
		}> => {
			const sub = base36uuid();
			const accountConfigId = deriveAccountConfigId(sub);
			await client.accountConfig.create({ accountConfigId, userId: sub });
			const account = await client.account.create({
				accountConfigId,
				username: OWN,
				email: OWN,
				authType: AccountAuthType.Password,
				syncedServices: [AccountService.Mail, AccountService.Calendar],
				imapHost: "imap.example.com",
				imapPort: 993,
				imapTls: true,
				imapStartTls: false,
				isActive: true,
				connectionState: ConnectionState.Authenticated,
			});
			const { outboxMessage, calendarStore } = client;
			const openQueue = () =>
				new OutboxQueueService({
					outboxMessageService: Object.assign(Object.create(outboxMessage), {
						createScheduled: async (
							...messages: Parameters<typeof outboxMessage.createScheduled>
						) => {
							await onStep("store");
							return outboxMessage.createScheduled(...messages);
						},
					}),
					outboxAttachmentService: client.outboxAttachment,
					outboxSchedulingPartService: client.outboxSchedulingPart,
					accountService: client.account,
					queue: {
						kind: "Standard",
						send: async ({ body }) => {
							await onStep("queue");
							jobs.push(body);
						},
					} as QueueProducer<SendMessageEvent>,
				});
			const by: Caller = {
				client: {
					...client,
					calendarStore: {
						repos: calendarStore.repos,
						commit: async (writes) => {
							await onStep("save");
							const saved = await calendarStore.commit(writes);
							await onStep("saved");
							return saved;
						},
					},
					outboxQueue: openQueue(),
				},
				config: testApiConfig(),
				identity: { kind: "user", accountConfigId, sub, email: OWN },
			};
			restart = () => {
				by.client.outboxQueue = openQueue();
			};
			await ask(
				listEvents as never,
				{
					query: { from: "2026-09-01T00:00:00Z", to: "2026-09-08T00:00:00Z" },
				},
				by,
			);
			const held =
				await client.calendarCollection.listByAccountConfig(accountConfigId);
			const calendar = held.find((one) => one.urlSegment === "default");
			assert.ok(calendar);
			return {
				by,
				calendar: calendar.calendarId,
				account: account.accountId,
			};
		};

		beforeEach(async () => {
			jobs = [];
			mails = [];
			onStep = async () => {};
			({
				by: caller,
				calendar: calendarId,
				account: accountId,
			} = await somebody());
		});

		const create =
			(more: Record<string, unknown> = {}, by?: Caller): Try =>
			() =>
				ask(
					createEvent as never,
					{
						requestBody: {
							calendarId,
							...LUNCH,
							attendees: people(ANNA, BEN, CLEO),
							...more,
						},
					},
					by,
				);
		const addressed = (event: CalendarObjectItem) => ({
			params: { calendarObjectId: event.calendarObjectId },
			query: { calendarId: event.calendarId },
			headers: { "If-Match": event.etag },
		});
		const update =
			(event: CalendarObjectItem, requestBody: Record<string, unknown>): Try =>
			() =>
				ask(updateEvent as never, { ...addressed(event), requestBody });
		const remove =
			(event: CalendarObjectItem): Try =>
			() =>
				ask(deleteEvent as never, addressed(event));
		const read = (event: CalendarObjectItem) =>
			ask(getEvent as never, addressed(event));

		const events = async (): Promise<CalendarObjectItem[]> => {
			const held = await client.calendarCollection.listByAccountConfig(
				caller.identity.accountConfigId,
			);
			const lists = await Promise.all(
				held.map((one) => client.calendarObject.listByCalendar(one.calendarId)),
			);
			return lists.flat();
		};
		const outbox = async (): Promise<string[]> => {
			const { items } = await client.outboxMessage.listByAccount(accountId);
			return items.map((row) => `${row.toAddresses[0]} ${row.status}`).sort();
		};

		/**
		 * Sends what is queued by the rule of the worker, which is tested itself in
		 * `send-order.test.ts` of the smtp-worker.
		 */
		const deliver = async (): Promise<void> => {
			for (const job of jobs.splice(0).flatMap((one) => [one, one])) {
				const { accountConfigId } = await client.account.get(job.accountId);
				const [row] = await client.outboxMessage.get(accountConfigId, [
					job.outboxMessageId,
				]);
				if (!row) continue;
				const isOrdered =
					row.status === OutboxMessageStatus.queued ||
					row.updatedAt === job.rowUpdatedAt;
				if (!isOrdered) continue;
				const part = await client.outboxSchedulingPart.find(
					row.outboxMessageId,
				);
				mails.push(`${part?.method} ${row.toAddresses[0]}`);
				await client.outboxMessage.delete(accountConfigId, row.outboxMessageId);
			}
		};

		/** The first try. Every one of these leaves the person with an error. */
		const ERRORS: ((attempt: Try) => Promise<unknown>)[] = [
			...(["store", "save", "saved", "queue"] as const).map(
				(at) => (attempt: Try) => stopAt(at, 1, attempt),
			),
			(attempt) => stopAt("queue", 2, attempt),
			(attempt) => stopAt("queue", 3, attempt),
			...(["store", "save"] as const).map((at) => async (attempt: Try) => {
				onStep = async (step) => {
					if (step === at) throw new Error("not now");
				};
				await assert.rejects(attempt());
			}),
			(attempt) => attempt(),
		];
		/** The server stopped during this try, so the person got no answer. */
		const stopAt = (at: Step, nth: number, attempt: Try): Promise<unknown> => {
			let left = nth;
			return new Promise((stopped, failed) => {
				onStep = (step) => {
					if (step === at) left -= 1;
					if (left > 0) return Promise.resolve();
					restart();
					stopped(null);
					return new Promise(() => {});
				};
				attempt().then(
					() => failed(new Error("the request came to its end")),
					failed,
				);
			});
		};

		/**
		 * Runs what a person does in every one of those cases, each time on an event
		 * of its own.
		 */
		const afterEveryError = async (
			run: (
				failing: (attempt: Try) => Promise<void>,
				check: (expected: string[]) => Promise<void>,
			) => Promise<void>,
		): Promise<void> => {
			for (const [index, fail] of ERRORS.entries()) {
				for (const event of await events()) await remove(event)();
				await deliver();
				mails = [];
				await run(
					async (attempt) => {
						await fail(attempt);
						onStep = async () => {};
						await deliver();
					},
					async (expected) => {
						await deliver();
						const which = `case ${index}`;
						assert.deepEqual(mails.sort(), expected, which);
						assert.deepEqual(await outbox(), [], which);
					},
				);
			}
		};

		const invited = async (): Promise<Answer> => {
			const event = await create()();
			await deliver();
			mails = [];
			return event;
		};

		/** The app sends the version it read. After a 412 the person opens the event again. */
		const saveAgain = async (
			event: CalendarObjectItem,
			patch: Record<string, unknown>,
		): Promise<Answer> => {
			const again = await update(event, patch)();
			return again.statusCode === 412
				? update(await read(event), patch)()
				: again;
		};

		it("invites every guest of a new event once, and makes one event", async () => {
			await afterEveryError(async (failing, check) => {
				const attempt = create({ eventId: anEventId() });

				await failing(attempt);
				const again = await attempt();

				assert.equal(again.summary, "Lunch");
				await check([`Request ${ANNA}`, `Request ${BEN}`, `Request ${CLEO}`]);
				assert.equal((await events()).length, 1);
			});
		});

		for (const [what, patch, expected] of [
			[
				"a new title",
				{ summary: "Dinner" },
				[`Request ${ANNA}`, `Request ${BEN}`, `Request ${CLEO}`],
			],
			[
				"a new time and place",
				{
					start: "2026-09-02T12:00:00Z",
					end: "2026-09-02T13:00:00Z",
					location: "Garden",
					attendees: people(CLEO, ANNA, BEN),
				},
				[`Request ${ANNA}`, `Request ${BEN}`, `Request ${CLEO}`],
			],
			[
				"a guest less",
				{ attendees: people(ANNA, BEN) },
				[`Cancel ${CLEO}`, `Request ${ANNA}`, `Request ${BEN}`],
			],
			[
				"no guests left",
				{ attendees: [] },
				[`Cancel ${ANNA}`, `Cancel ${BEN}`, `Cancel ${CLEO}`],
			],
		] as const) {
			const skip = isSlow && what !== "a guest less";
			it(`mails every guest once about ${what}`, { skip }, async () => {
				await afterEveryError(async (failing, check) => {
					const event = await invited();

					await failing(update(event, patch));
					const again = await saveAgain(event, patch);

					assert.equal(again.statusCode, undefined);
					await check([...expected]);
				});
			});
		}

		it("mails every guest once when two tries got no answer", async () => {
			for (const at of ["save", "saved", "queue"] as const) {
				const event = await invited();
				const dinner = { summary: "Dinner" };

				await stopAt("save", 1, update(event, dinner));
				await stopAt(at, 1, update(event, dinner));
				onStep = async () => {};
				await saveAgain(event, dinner);
				await deliver();

				assert.deepEqual(
					mails.sort(),
					[`Request ${ANNA}`, `Request ${BEN}`, `Request ${CLEO}`],
					at,
				);
				assert.deepEqual(await outbox(), [], at);
			}
		});

		it("reaches the guest who was missed when a new event is saved again without guests", async () => {
			const eventId = anEventId();
			await create({ eventId })();
			await deliver();
			mails = [];
			const withoutGuests = create({ eventId, attendees: [] });

			await savedWithoutReaching(2, withoutGuests);
			assert.deepEqual(await outbox(), [`${BEN} failed`]);
			await withoutGuests();
			await deliver();

			assert.deepEqual(mails.sort(), [
				`Cancel ${ANNA}`,
				`Cancel ${BEN}`,
				`Cancel ${CLEO}`,
			]);
			assert.deepEqual(await outbox(), []);
		});

		it("leaves no guest out of a cancellation, and tells each one once", async () => {
			await afterEveryError(async (failing, check) => {
				const event = await invited();

				await failing(remove(event));
				await remove(event)();

				await check([`Cancel ${ANNA}`, `Cancel ${BEN}`, `Cancel ${CLEO}`]);
				assert.deepEqual(await events(), []);
			});
		});

		it("sends one answer to an invitation", async () => {
			await afterEveryError(async (failing, check) => {
				const event = await invitation();

				await failing(update(event, { answer: "Accepted" })).catch(() => {});
				onStep = async () => {};
				await deliver();
				if (mails.length === 0) await saveAgain(event, { answer: "Accepted" });

				await check([`Reply ${ANNA}`]);
			});
		});

		it("tells the guests the last text when it changed between two tries", async () => {
			await afterEveryError(async (failing, check) => {
				const eventId = anEventId();

				await failing(create({ eventId }));
				const invitedAlready = [...mails];
				await create({ eventId, summary: "Picnic" })();

				const [event, ...others] = await events();
				assert.equal(event.summary, "Picnic");
				assert.deepEqual(others, []);
				await check(
					[
						...invitedAlready,
						`Request ${ANNA}`,
						`Request ${BEN}`,
						`Request ${CLEO}`,
					].sort(),
				);
			});
		});

		const another = async (
			more: Record<string, unknown> = {},
		): Promise<string> => {
			const other = await client.calendarCollection.createExclusive({
				accountConfigId: caller.identity.accountConfigId,
				urlSegment: "work",
				displayName: "Work",
				source: "UserCreated",
				...more,
			});
			assert.ok(other);
			return other.calendarId;
		};

		const moveTo = (resourceName: string, calendar: string): Try =>
			create({
				eventId: resourceName.replace(".ics", ""),
				calendarId: calendar,
			});

		it("moves the event when the second try is for another calendar, and invites every guest once", async () => {
			const other = await another();
			await afterEveryError(async (failing, check) => {
				const eventId = anEventId();

				await failing(create({ eventId }));
				const again = await create({ eventId, calendarId: other })();

				const [event, ...others] = await events();
				assert.deepEqual(others, []);
				assert.equal(event.calendarId, other);
				assert.equal(again.calendarId, other);
				assert.equal(again.calendarObjectId, event.calendarObjectId);
				await check([`Request ${ANNA}`, `Request ${BEN}`, `Request ${CLEO}`]);
			});
		});

		it("mails nobody about a move alone, whatever goes wrong", async () => {
			const other = await another();
			for (const at of ["save", "saved"] as const) {
				const eventId = anEventId();
				const first = await create({ eventId, ...WEEKLY })();
				await ask(updateEvent as never, {
					...addressed(first),
					query: {
						calendarId,
						scope: "This",
						recurrenceId: "2026-09-09T10:00:00Z",
					},
					requestBody: { summary: "Dinner" },
				});
				await deliver();
				mails = [];
				await recordCalendarReply(client.calendarStore, {
					accountConfigId: caller.identity.accountConfigId,
					selfAddresses: [OWN],
					icalData: answerOf(ANNA, first.icalUid, "20260909T100000Z"),
				});
				const before = await read(first);
				assert.match(before.icalData, /SUMMARY:Dinner/);
				assert.match(before.icalData, /PARTSTAT=ACCEPTED/);
				const move = create({ eventId, ...WEEKLY, calendarId: other });

				await stopAt(at, 1, move);
				onStep = async () => {};
				const again = await move();
				await deliver();

				assert.deepEqual(mails, [], at);
				assert.deepEqual(await outbox(), [], at);
				const [event, ...others] = await events();
				assert.deepEqual(others, [], at);
				assert.equal(event.calendarId, other, at);
				assert.equal(event.icalData, before.icalData, at);
				assert.equal((await read(first)).statusCode, 404, at);
				await remove(again)();
			}
		});

		it("mails every guest once about a move with another text and a guest less", async () => {
			const other = await another();
			await afterEveryError(async (failing, check) => {
				const eventId = anEventId();
				const first = await create({ eventId })();
				await deliver();
				mails = [];
				const move = create({
					eventId,
					calendarId: other,
					summary: "Dinner",
					attendees: people(ANNA, BEN),
				});

				await failing(move);
				await move();

				const [event, ...others] = await events();
				assert.deepEqual(others, []);
				assert.deepEqual(
					[event.calendarId, event.summary, event.icalUid],
					[other, "Dinner", first.icalUid],
				);
				await check([`Cancel ${CLEO}`, `Request ${ANNA}`, `Request ${BEN}`]);
			});
		});

		it("still knows the mails from before a move", async () => {
			const other = await another();
			const eventId = anEventId();
			await savedWithoutReaching(2, create({ eventId }));
			const move = create({ eventId, calendarId: other });
			await stopAt("saved", 1, move);
			onStep = async () => {};

			const [moved] = await events();
			assert.equal(moved.calendarId, other);
			assert.deepEqual(
				(await read(moved)).sends.map(({ email }) => email),
				[BEN],
			);
			mails = [];
			await remove(moved)();
			await deliver();

			assert.deepEqual(mails.sort(), CANCELLED);
			assert.deepEqual(await outbox(), []);
		});

		it("cancels nothing when a moved event is deleted where it was", async () => {
			const other = await another();
			const eventId = anEventId();
			const first = await create({ eventId })();
			await deliver();
			await stopAt("save", 1, update(first, { attendees: [] }));
			onStep = async () => {};
			const moved = await create({ eventId, calendarId: other })();
			mails = [];

			assert.equal((await remove(first)()).statusCode, 404);
			await deliver();
			assert.deepEqual(mails, []);
			assert.equal((await events()).length, 1);

			await remove(moved)();
			await deliver();
			assert.deepEqual(mails.sort(), CANCELLED);
			assert.deepEqual(await outbox(), []);
		});

		it("leaves the event as it was when the other calendar can't take it", async () => {
			const eventId = anEventId();
			const first = await create({ eventId })();
			await deliver();
			mails = [];
			const before = await events();

			for (const [urlSegment, more] of [
				["feed", { source: "Subscribed" }],
				["chores", { componentSet: "VtodoOnly" }],
			] as const) {
				const refused = await create({
					eventId,
					calendarId: await another({ urlSegment, ...more }),
					summary: "Dinner",
				})();
				assert.equal(refused.statusCode, 400);
			}
			await deliver();

			assert.equal(before[0].calendarObjectId, first.calendarObjectId);
			assert.deepEqual(await events(), before);
			assert.deepEqual(mails, []);
		});

		it("makes one event and one invitation when two tries for two calendars run at once", async () => {
			const other = await another();
			for (const at of ["store", "save", "saved", "queue"] as const) {
				const eventId = anEventId();
				await overlapping(
					at,
					create({ eventId }),
					create({ eventId, calendarId: other }),
				);

				const [event, ...others] = await events();
				assert.deepEqual(others, [], at);
				assert.deepEqual(
					mails.sort(),
					[`Request ${ANNA}`, `Request ${BEN}`, `Request ${CLEO}`],
					at,
				);
				assert.deepEqual(await outbox(), [], at);
				await remove(event)();
				await deliver();
				mails = [];
			}
		});

		it("loses nothing that happens to an event while it moves", async () => {
			const other = await another();
			const third = await another({ urlSegment: "third" });
			const invitedAnew = [
				`Request ${ANNA}`,
				`Request ${BEN}`,
				`Request ${CLEO}`,
			];
			const answer =
				({ icalUid }: Answer): Try =>
				async () => {
					await recordCalendarReply(client.calendarStore, {
						accountConfigId: caller.identity.accountConfigId,
						selfAddresses: [OWN],
						icalData: answerOf(ANNA, icalUid, ""),
					});
					return {} as Answer;
				};
			for (const [what, meanwhile, expected] of [
				["answer", answer, []],
				["move", ({ resourceName }) => moveTo(resourceName, third), []],
				["delete", remove, [...CANCELLED, ...invitedAnew]],
			] as [string, (event: Answer) => Try, string[]][]) {
				const first = await create({ eventId: anEventId() })();
				await deliver();
				mails = [];

				await overlapping(
					"save",
					moveTo(first.resourceName, other),
					meanwhile(first),
				);

				const [event, ...others] = await events();
				assert.deepEqual([event.calendarId, others], [other, []], what);
				assert.equal(event.icalUid === first.icalUid, what !== "delete", what);
				assert.equal(
					event.icalData.includes("PARTSTAT=ACCEPTED"),
					what === "answer",
					what,
				);
				assert.deepEqual(mails.sort(), expected, what);
				await remove(event)();
				await deliver();
			}
		});

		it("makes an event again that was deleted since, and invites its guests", async () => {
			const eventId = anEventId();
			const first = await create({ eventId })();
			await remove(first)();
			await deliver();
			mails = [];

			const again = await create({ eventId })();
			await deliver();

			assert.notEqual(again.icalUid, first.icalUid);
			assert.equal(mails.length, 3);
		});

		it("keeps the guests who were added since when the second try says nothing about guests", async () => {
			const eventId = anEventId();
			const attempt = create({ eventId, attendees: undefined });
			const event = await attempt();
			await update(event, { attendees: people(ANNA, BEN) })();
			await deliver();
			mails = [];

			await attempt();
			await deliver();
			assert.deepEqual(mails, []);

			await create({ eventId, attendees: [] })();
			await deliver();
			assert.deepEqual(mails.sort(), [`Cancel ${ANNA}`, `Cancel ${BEN}`]);
		});

		it("doesn't mix up two people who use the same id", async () => {
			const eventId = anEventId();
			const other = await somebody();

			const mine = await create({ eventId })();
			const theirs = await create(
				{ eventId, calendarId: other.calendar, summary: "Theirs" },
				other.by,
			)();

			assert.notEqual(theirs.calendarObjectId, mine.calendarObjectId);
			assert.equal((await read(mine)).summary, "Lunch");
		});

		it("makes a new event for each save that gives no id", async () => {
			await create()();
			await create()();

			assert.equal((await events()).length, 2);
		});

		/** Holds the first request from now on that comes to this step. */
		const holdAt = (at: Step) => {
			const reached = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			let isHeld = false;
			onStep = async (step) => {
				if (isHeld || step !== at) return;
				isHeld = true;
				reached.resolve();
				await released.promise;
			};
			return { reached: reached.promise, release: released.resolve };
		};

		/** Until a request is that far, or for a moment when it waits for another one. */
		const orWaiting = (isThere: Promise<unknown>): Promise<unknown> =>
			Promise.race([isThere, new Promise((done) => setTimeout(done, 200))]);

		/** Runs the second request while the first one is still under way. */
		const overlapping = async (
			at: Step,
			first: Try,
			second: Try,
		): Promise<void> => {
			const held = holdAt(at);
			const busy = first().catch(() => {});
			await held.reached;
			const next = second();
			await orWaiting(next);
			await deliver();
			held.release();
			await Promise.all([busy, next]);
			await deliver();
		};

		it("mails every guest once when the person doesn't wait for the first try", async () => {
			for (const at of ["store", "save", "queue"] as const) {
				for (const event of await events()) await remove(event)();
				await deliver();
				mails = [];
				const attempt = create({ eventId: anEventId() });
				await overlapping(at, attempt, attempt);
				assert.deepEqual(mails.sort(), [
					`Request ${ANNA}`,
					`Request ${BEN}`,
					`Request ${CLEO}`,
				]);
				const [event, ...others] = await events();
				assert.deepEqual(others, []);

				mails = [];
				const dinner = update(event, { summary: "Dinner" });
				await overlapping(at, dinner, () =>
					saveAgain(event, { summary: "Dinner" }),
				);
				assert.deepEqual(mails.sort(), [
					`Request ${ANNA}`,
					`Request ${BEN}`,
					`Request ${CLEO}`,
				]);

				mails = [];
				const [changed] = await events();
				await overlapping(at, remove(changed), remove(changed));
				assert.deepEqual(mails.sort(), [
					`Cancel ${ANNA}`,
					`Cancel ${BEN}`,
					`Cancel ${CLEO}`,
				]);
				assert.deepEqual(await outbox(), []);
			}
		});

		it("tells every guest that an event is gone when it is deleted three times at once", async () => {
			const event = await invited();
			const again = () => remove(event)().catch(() => {});

			const save = holdAt("save");
			const first = again();
			await save.reached;
			const nextSave = holdAt("save");
			const second = again();
			await orWaiting(nextSave.reached);
			const queue = holdAt("queue");
			save.release();
			await queue.reached;
			const nextQueue = holdAt("queue");
			const third = again();
			await orWaiting(nextQueue.reached);
			nextSave.release();
			await orWaiting(second);
			nextQueue.release();
			queue.release();
			await Promise.all([first, second, third]);
			await deliver();

			assert.deepEqual(mails.sort(), CANCELLED);
			assert.deepEqual(await outbox(), []);
		});

		it("tells every guest that an event is gone when one of three deletes is slow", async () => {
			const event = await invited();
			const again = () => remove(event)().catch(() => {});

			const store = holdAt("store");
			const slow = again();
			await store.reached;
			const save = holdAt("save");
			const second = again();
			await orWaiting(save.reached);
			const slowSave = holdAt("save");
			store.release();
			await slowSave.reached;
			save.release();
			await orWaiting(second);
			await deliver();
			const third = again();
			await orWaiting(third);
			await deliver();
			slowSave.release();
			await Promise.all([slow, second, third]);
			await deliver();

			assert.deepEqual(mails.sort(), CANCELLED);
			assert.deepEqual(await outbox(), []);
		});

		it("shows the mail of a guest who wasn't reached in the Outbox, and sends it at the next save", async () => {
			let queued = 0;
			onStep = async (step) => {
				if (step === "queue") queued += 1;
				if (queued === 2) throw new Error("not now");
			};

			const saved = await create()();

			assert.deepEqual(
				saved.sends.map(({ email, status }) => `${email} ${status}`),
				[`${ANNA} queued`, `${BEN} failed`, `${CLEO} queued`],
			);
			onStep = async () => {};
			await deliver();
			assert.deepEqual(mails, [`Request ${ANNA}`, `Request ${CLEO}`]);
			assert.deepEqual(await outbox(), [`${BEN} failed`]);

			await update(saved, LUNCH)();
			await deliver();
			assert.deepEqual(mails.sort(), [
				`Request ${ANNA}`,
				`Request ${BEN}`,
				`Request ${CLEO}`,
			]);
		});

		/** The event was saved, and one guest wasn't reached. */
		const savedWithoutReaching = async (
			guest: number,
			attempt: Try,
		): Promise<Answer> => {
			let queued = 0;
			onStep = async (step) => {
				if (step === "queue") queued += 1;
				if (step === "queue" && queued === guest) throw new Error("not now");
			};
			const saved = await attempt();
			onStep = async () => {};
			await deliver();
			return saved;
		};

		for (const [what, series, date] of [
			["an event", {}, ""],
			["a series", WEEKLY, ""],
			["one date of a series", WEEKLY, "20260909T100000Z"],
		] as const) {
			it(`reaches the guest who was missed after another one answered for ${what}`, async () => {
				const saved = await savedWithoutReaching(2, create(series));
				assert.deepEqual(await outbox(), [`${BEN} failed`]);
				const { calendarStore } = client;
				const outcome = await recordCalendarReply(calendarStore, {
					accountConfigId: caller.identity.accountConfigId,
					selfAddresses: [OWN],
					icalData: answerOf(ANNA, saved.icalUid, date),
				});
				assert.equal(outcome, "Recorded");
				mails = [];

				const again = await update(await read(saved), LUNCH)();
				await deliver();

				assert.deepEqual(
					again.sends.map(({ email }) => email),
					[BEN],
				);
				assert.deepEqual(mails, [`Request ${BEN}`]);
				assert.deepEqual(await outbox(), []);
			});
		}

		it("mails every guest of a series once about a change of one date", {
			skip: isSlow,
		}, async () => {
			await afterEveryError(async (failing, check) => {
				const event = await create(WEEKLY)();
				await deliver();
				mails = [];
				const change = {
					scope: "This",
					recurrenceId: "2026-09-09T10:00:00Z",
					summary: "Dinner",
				};

				await failing(update(event, change));
				await saveAgain(event, change);

				await check([`Request ${ANNA}`, `Request ${BEN}`, `Request ${CLEO}`]);
			});
		});

		it("keeps the mails about a date that was taken out in the Outbox, and sends them at the next save of the series", async () => {
			const event = await create(WEEKLY)();
			await deliver();
			mails = [];
			const removeDate: Try = () =>
				ask(deleteEvent as never, {
					...addressed(event),
					query: {
						calendarId,
						scope: "This",
						recurrenceId: "2026-09-09T10:00:00Z",
					},
				});

			await savedWithoutReaching(2, removeDate);
			assert.deepEqual(await outbox(), [`${BEN} failed`]);
			await update(await read(event), LUNCH)();
			await deliver();

			assert.deepEqual(mails.sort(), [
				`Request ${ANNA}`,
				`Request ${BEN}`,
				`Request ${CLEO}`,
			]);
		});

		it("leaves a mail that may have arrived to the person, whatever its last send said", async () => {
			const event = await invited();
			await savedWithoutReaching(1, update(event, { summary: "Dinner" }));
			const { items } = await client.outboxMessage.listByAccount(accountId);
			const [left] = items;
			assert.ok(left);
			const { sending, unfiled, queued, failed } = OutboxMessageStatus;
			for (const status of [sending, unfiled, queued, failed])
				await client.outboxMessage.update(
					left.accountConfigId,
					left.outboxMessageId,
					{ status },
				);
			mails = [];

			const again = await update(await read(event), { summary: "Dinner" })();
			await deliver();
			assert.deepEqual(again.sends, []);
			assert.deepEqual(mails, []);
			assert.deepEqual(await outbox(), [`${left.toAddresses[0]} failed`]);

			await update(await read(event), LUNCH)();
			await deliver();
			assert.equal(mails.length, 3);
			assert.deepEqual(await outbox(), [`${left.toAddresses[0]} failed`]);
		});

		it("sends the last answer when an earlier one never went out", async () => {
			const event = await invitation();
			const answer =
				(answered: string): Try =>
				async () =>
					update(await read(event), { answer: answered })();

			await savedWithoutReaching(1, answer("Accepted"));
			await answer("Declined")();
			await deliver();

			assert.deepEqual(mails, [`Reply ${ANNA}`]);
			assert.deepEqual(await outbox(), []);
		});

		it("sends the last answer for each date of a series", async () => {
			const event = await invitation(["RRULE:FREQ=WEEKLY"]);
			const answer =
				(day: string, answered: string): Try =>
				async () =>
					update(await read(event), {
						scope: "This",
						recurrenceId: `2026-09-${day}T10:00:00Z`,
						answer: answered,
					})();

			await savedWithoutReaching(1, answer("09", "Accepted"));
			await answer("16", "Accepted")();
			await answer("09", "Declined")();
			await deliver();

			assert.deepEqual(mails, [`Reply ${ANNA}`, `Reply ${ANNA}`]);
			assert.deepEqual(await outbox(), []);
		});

		it("still tells a guest that an event is gone when a new one was made under its id", async () => {
			const eventId = anEventId();
			const first = await create({ eventId })();
			await deliver();
			await savedWithoutReaching(2, remove(first));
			mails = [];

			const made = await create({ eventId })();
			await deliver();
			assert.deepEqual(await outbox(), [`${BEN} failed`]);
			await update(made, LUNCH)();
			await deliver();

			assert.deepEqual(mails.sort(), [
				`Cancel ${BEN}`,
				`Request ${ANNA}`,
				`Request ${BEN}`,
				`Request ${CLEO}`,
			]);
			assert.deepEqual(await outbox(), []);
		});

		it("says that an event is gone when every guest was told", async () => {
			const event = await invited();
			await remove(event)();

			assert.equal((await remove(event)()).statusCode, 404);
		});

		it("invites a hundred and fifty guests once", async () => {
			const guests = Array.from(
				{ length: 150 },
				(_, index) => `guest-${index}@example.org`,
			);
			const attempt = create({
				eventId: anEventId(),
				attendees: people(...guests),
			});

			await stopAt("queue", 100, attempt);
			onStep = async () => {};
			await attempt();
			await deliver();

			assert.deepEqual(
				mails.sort(),
				guests.map((guest) => `Request ${guest}`).sort(),
			);
		});

		/** An event of somebody else, with the reader as its guest. */
		const invitation = async (
			series: string[] = [],
		): Promise<CalendarObjectItem> => {
			const uid = base36uuid();
			const write = await prepareCalendarObject(
				{ timezone: "Europe/Amsterdam" },
				{
					accountConfigId: caller.identity.accountConfigId,
					calendarId,
					resourceName: `${uid}.ics`,
					icalData: [
						"BEGIN:VCALENDAR",
						"VERSION:2.0",
						"PRODID:-//example//EN",
						"BEGIN:VEVENT",
						`UID:${uid}`,
						"DTSTAMP:20260801T090000Z",
						"DTSTART:20260902T100000Z",
						"DTEND:20260902T110000Z",
						"SUMMARY:Party",
						...series,
						`ORGANIZER:mailto:${ANNA}`,
						`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${OWN}`,
						"END:VEVENT",
						"END:VCALENDAR",
						"",
					].join("\r\n"),
				},
			);
			assert.ok(write.ok);
			await client.calendarStore.commit([write.value]);
			const found = await client.calendarObject.findByUid(calendarId, uid);
			assert.ok(found);
			return found;
		};
	});
}

/** The reply of a guest who comes to the event, or to one date of it. */
const answerOf = (guest: string, uid: string, date: string): string =>
	[
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//example//EN",
		"METHOD:REPLY",
		"BEGIN:VEVENT",
		`UID:${uid}`,
		"DTSTAMP:20260901T090000Z",
		"DTSTART:20260902T100000Z",
		...(date === ""
			? []
			: [
					"END:VEVENT",
					"BEGIN:VEVENT",
					`UID:${uid}`,
					"DTSTAMP:20260901T090000Z",
					`RECURRENCE-ID:${date}`,
					`DTSTART:${date}`,
				]),
		`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${guest}`,
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");

let made = 0;
const anEventId = (): string => {
	made += 1;
	return made.toString(16).padStart(32, "0");
};
