import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import {
	prepareCalendarObject,
	recordCalendarReply,
} from "@remit/calendar-service";
import type {
	CalendarObjectItem,
	OutboxSchedulingPartItem,
	QueueProducer,
} from "@remit/data-ports";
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
		let lastPart: Map<string, OutboxSchedulingPartItem>;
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
			lastPart = new Map();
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

		const events = () => client.calendarObject.listByCalendar(calendarId);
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
				assert.ok(part);
				mails.push(`${part.method} ${row.toAddresses[0]}`);
				lastPart.set(part.recipient, part);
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

		it("keeps the event where it is when the second try is for another calendar", async () => {
			const other = await client.calendarCollection.createExclusive({
				accountConfigId: caller.identity.accountConfigId,
				urlSegment: "work",
				displayName: "Work",
				source: "UserCreated",
			});
			assert.ok(other);
			const eventId = anEventId();

			await create({ eventId })();
			const again = await create({ eventId, calendarId: other.calendarId })();
			await deliver();

			assert.equal(again.calendarId, calendarId);
			assert.equal(mails.length, 3);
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

		it("says in the mail when the event is", async () => {
			await savedWithoutReaching(2, create());
			const { items } = await client.outboxMessage.listByAccount(accountId);
			assert.deepEqual(
				items.map(({ textBody }) => textBody),
				[
					"Invitation: Lunch\nWhen: Wednesday, 2 September 2026, 10:00–11:00, Coordinated Universal Time\n",
				],
			);
		});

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

		it("tells a guest who is taken off from a date on once that the series ends before it", {
			skip: isSlow,
		}, async () => {
			await afterEveryError(async (failing) => {
				const event = await create(WEEKLY)();
				await deliver();
				mails = [];
				const takeOffCleo: Try = async () =>
					ask(updateEvent as never, {
						...addressed(await read(event)),
						query: {
							calendarId,
							scope: "Following",
							recurrenceId: "2026-09-16T10:00:00Z",
						},
						requestBody: { attendees: people(ANNA, BEN) },
					});

				await failing(takeOffCleo);
				await takeOffCleo();
				const parts = await events();
				assert.equal(parts.length, 2);
				// A series that was split is refused. Saving a part again sends what is left.
				for (const part of parts) await update(part, { summary: "Lunch" })();
				await deliver();

				assert.deepEqual(mails.sort(), [
					`Request ${ANNA}`,
					`Request ${ANNA}`,
					`Request ${BEN}`,
					`Request ${BEN}`,
					`Request ${CLEO}`,
				]);
				const told = lastPart.get(CLEO);
				assert.match(told?.icalData ?? "", /;UNTIL=20260916T095959Z\r\n/);
				// Else a guest's calendar can take it for the invitation it has already.
				assert.equal(told?.sequence, event.sequence + 1);
				const left = await outbox();
				assert.ok(!left.some((row) => row.startsWith(CLEO)));
			});
		});

		for (const [what, scope] of [
			["a date that was", "This"],
			["later dates that were", "Following"],
		]) {
			it(`keeps the mails about ${what} taken out in the Outbox, and sends them at the next save of the series`, async () => {
				const event = await create(WEEKLY)();
				await deliver();
				mails = [];
				const removeDates: Try = () =>
					ask(deleteEvent as never, {
						...addressed(event),
						query: { calendarId, scope, recurrenceId: "2026-09-09T10:00:00Z" },
					});

				await savedWithoutReaching(2, removeDates);
				assert.deepEqual(await outbox(), [`${BEN} failed`]);
				const left = await read(event);
				await update(left, LUNCH)();
				await deliver();

				assert.deepEqual(mails.sort(), [
					`Request ${ANNA}`,
					`Request ${BEN}`,
					`Request ${CLEO}`,
				]);
				// Else a guest's calendar can take it for the invitation it has already.
				const raised = event.sequence + 1;
				assert.deepEqual(
					[...lastPart.values()].map(({ sequence }) => sequence),
					[raised, raised, raised],
				);
				const saved = await read(event);
				assert.deepEqual([saved.sequence, saved.etag], [raised, left.etag]);
			});
		}

		it("gives a guest who is put back a higher SEQUENCE when the series changed meanwhile", async () => {
			const event = await create({ ...WEEKLY, attendees: people(ANNA) })();
			await update(event, { attendees: [] })();
			const alone = await read(event);
			await update(alone, { recurrenceRule: "FREQ=WEEKLY;COUNT=3" })();
			await update(await read(event), { attendees: people(ANNA) })();
			await deliver();

			assert.equal(lastPart.get(ANNA)?.sequence, event.sequence + 1);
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

		/** Every date the person sees in September, in all calendars. */
		const shown = async (): Promise<string[]> => {
			const { items } = (await ask(listEvents as never, {
				query: { from: "2026-09-01T00:00:00Z", to: "2026-10-01T00:00:00Z" },
			})) as unknown as { items: { start: string; summary: string }[] };
			return items
				.map(({ start, summary }) => `${start.slice(8, 10)} ${summary}`)
				.sort();
		};
		const DAILY = { recurrenceRule: "FREQ=DAILY;COUNT=6" };
		/** From the fourth date on it is a dinner without Cleo. */
		const changeFollowing = (event: CalendarObjectItem) =>
			ask(updateEvent as never, {
				...addressed(event),
				query: {
					calendarId: event.calendarId,
					scope: "Following",
					recurrenceId: "2026-09-05T10:00:00Z",
				},
				requestBody: { summary: "Dinner", attendees: people(ANNA, BEN) },
			});
		const LUNCHES = ["02 Lunch", "03 Lunch", "04 Lunch"];
		const DINNERS = ["05 Dinner", "06 Dinner", "07 Dinner"];

		const assertRefused = async (attempt: Try): Promise<void> => {
			const { statusCode, body } = await attempt();
			const { code } = body as unknown as { code: string };
			assert.deepEqual([statusCode, code], [400, "series_has_changed_dates"]);
		};

		it("refuses to save a series again after a change of this and following", async () => {
			const eventId = anEventId();
			const again = (more = {}) => create({ eventId, ...DAILY, ...more });
			const work = await client.calendarCollection.createExclusive({
				accountConfigId: caller.identity.accountConfigId,
				urlSegment: "work",
				displayName: "Work",
				source: "UserCreated",
			});
			assert.ok(work);
			const first = await again()();
			const later = await changeFollowing(first);
			await deliver();
			mails = [];

			await assertRefused(again());
			await assertRefused(again({ recurrenceRule: "FREQ=DAILY;COUNT=10" }));
			await assertRefused(again({ calendarId: work.calendarId }));
			await assertRefused(again({ recurrenceRule: "" }));
			await deliver();
			assert.deepEqual(await shown(), [...LUNCHES, ...DINNERS]);
			assert.deepEqual(mails, []);

			await remove(await read(first))();
			await assertRefused(again());
			assert.deepEqual(await shown(), DINNERS);

			await remove(later)();
			await again()();
			assert.equal((await shown()).length, 6);
		});

		it("refuses to save a series again when this and following changes during that save", async () => {
			const eventId = anEventId();
			const event = await create({ eventId, ...DAILY })();
			const { calendarObject } = client;
			let isCut = false;
			const slow = {
				...caller,
				client: {
					...caller.client,
					calendarObject: Object.assign(Object.create(calendarObject), {
						listByUidPrefix: async (
							...asked: Parameters<typeof calendarObject.listByUidPrefix>
						) => {
							const found = await calendarObject.listByUidPrefix(...asked);
							if (!isCut) {
								isCut = true;
								await changeFollowing(event);
							}
							return found;
						},
					}),
				},
			};

			await assertRefused(
				create({ eventId, ...DAILY, summary: "Brunch" }, slow),
			);

			assert.deepEqual(await shown(), [...LUNCHES, ...DINNERS]);
		});

		/** A dinner from this date on. */
		const makeDinner = (
			event: CalendarObjectItem,
			recurrenceId: string,
			by?: Caller,
		) =>
			ask(
				updateEvent as never,
				{
					params: { calendarObjectId: event.calendarObjectId },
					query: { calendarId, scope: "Following", recurrenceId },
					headers: {},
					requestBody: { summary: "Dinner" },
				},
				by,
			);

		it("gives the later part the same name and UID when the same change is made again", async () => {
			const event = await create(DAILY)();
			/** The name and UID of the later part, from a try that isn't saved. */
			const tried = async (recurrenceId: string): Promise<string[]> => {
				const names: string[] = [];
				const commit: typeof client.calendarStore.commit = async (writes) => {
					for (const write of writes) {
						if (write.kind !== "PutObject") continue;
						names.push(write.object.resourceName, write.object.icalUid);
					}
					throw new Error("not now");
				};
				const calendarStore = { repos: client.calendarStore.repos, commit };
				const by = { ...caller, client: { ...caller.client, calendarStore } };
				await assert.rejects(makeDinner(event, recurrenceId, by));
				return names.slice(-2);
			};

			const first = await tried("2026-09-05T10:00:00Z");
			assert.match(first[0], /^later-/);
			assert.deepEqual(await tried("2026-09-05T12:00:00+02:00"), first);
			const other = await tried("2026-09-06T10:00:00Z");
			assert.ok(other.every((one) => !first.includes(one)));

			await makeDinner(event, "2026-09-05T10:00:00Z");
			const names = (await events()).map((one) => [
				one.resourceName,
				one.icalUid,
			]);
			assert.equal(names.length, 2);
			assert.ok(
				names.some(([name, uid]) => `${name} ${uid}` === first.join(" ")),
			);
		});

		it("keeps a later part that was made meanwhile, also when the event is as it was again", async () => {
			// Of somebody else, because a split raises the SEQUENCE of the person's own.
			const event = await update(await invitation(), DAILY)();
			let kept: Answer | undefined;
			onStep = async (step) => {
				if (step !== "save") return;
				onStep = async () => {};
				kept = await makeDinner(event, "2026-09-05T10:00:00Z");
				await update(await read(event), DAILY)();
				assert.equal((await read(event)).etag, event.etag);
			};

			await makeDinner(event, "2026-09-05T10:00:00Z");

			assert.ok(kept);
			assert.equal((await read(kept)).etag, kept.etag);
			assert.equal((await events()).length, 3);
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
