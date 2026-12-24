import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { prepareCalendarObject } from "@remit/calendar-service";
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

type Caller = HandlerContext<"smtp" | "calendar">;
type Answer = CalendarObjectItem & {
	statusCode?: number;
	sends: { email: string; status: string }[];
	body?: { sends: { email: string; status: string }[] };
};
type Try = () => Promise<Answer>;
type Step = "store" | "save" | "queue";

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
			client: { ...client, ...repositories } as RemitClient,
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
		let client: RemitClient;
		let close: () => Promise<void>;
		let caller: Caller;
		let accountId: string;
		let calendarId: string;
		let jobs: SendMessageEvent[];
		let mails: string[];
		let onStep: (step: Step) => Promise<void>;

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
			const by: Caller = {
				client: {
					...client,
					calendarStore: {
						repos: calendarStore.repos,
						commit: async (writes) => {
							await onStep("save");
							return calendarStore.commit(writes);
						},
					},
					outboxQueue: new OutboxQueueService({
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
					}),
				},
				config: testApiConfig(),
				identity: { kind: "user", accountConfigId, sub, email: OWN },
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

		const events = () => client.calendarObject.listByCalendar(calendarId);
		const outbox = async (): Promise<string[]> => {
			const { items } = await client.outboxMessage.listByAccount(accountId);
			return items.map((row) => `${row.toAddresses[0]} ${row.status}`).sort();
		};

		/** Sends what is queued the way the worker does, which can get a job again. */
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
			...(["store", "save", "queue"] as const).map(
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
		/** A try that got as far as this step, and never gave an answer. */
		const stopAt = (at: Step, nth: number, attempt: Try): Promise<unknown> => {
			let left = nth;
			return new Promise((stopped, failed) => {
				onStep = (step) => {
					if (step === at) left -= 1;
					if (left > 0) return Promise.resolve();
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
		] as const) {
			// The update that also cancels covers both on Cloudflare, where each try is slow.
			const skip = host === "Cloudflare" && what !== "a guest less";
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
				source: "Custom",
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

		it("makes two events for two saves without an id", async () => {
			await create()();
			await create()();

			assert.equal((await events()).length, 2);
		});

		/** Holds the first request at a step, and lets it go once the second is done. */
		const overlapping = async (
			at: Step,
			first: Try,
			second: Try,
		): Promise<void> => {
			const reached = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			let isHeld = false;
			onStep = async (step) => {
				if (isHeld || step !== at) return;
				isHeld = true;
				reached.resolve();
				await released.promise;
			};
			const busy = first().catch(() => {});
			await reached.promise;
			await second();
			await deliver();
			released.resolve();
			await busy;
			await deliver();
		};

		it("mails every guest once when the first try is still busy", async () => {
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
		const invitation = async (): Promise<CalendarObjectItem> => {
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

let made = 0;
const anEventId = (): string => {
	made += 1;
	return made.toString(16).padStart(32, "0");
};
