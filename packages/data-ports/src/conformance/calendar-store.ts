import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import {
	AccountAuthType,
	AccountService,
	CalendarChangeKind,
	CalendarChangeState,
	CalendarEventStatus,
	CalendarSource,
	CalendarTransparency,
	ZoneCertainty,
} from "@remit/domain-enums";
import { CalendarOvertakenError } from "../errors.js";
import {
	connectedCalendarUrlSegment,
	deriveCalendarId,
	deriveCalendarObjectId,
} from "../id.js";
import type {
	CalendarWrite,
	ICalendarStore,
	PutCalendarObjectWrite,
	RequireConnectedCalendarWrite,
	RequireEventWrite,
} from "../interfaces/calendar-store.js";
import type {
	AccountItem,
	CalendarChangeItem,
	CalendarCollectionItem,
	PutCalendarChangeInput,
	UpdateCalendarCollectionInput,
} from "../types.js";

/** What the store looks at on an account. */
export type CalendarAccount = Pick<
	AccountItem,
	"accountId" | "accountConfigId" | "syncedServices" | "deletedAt"
> &
	Partial<Pick<AccountItem, "authType" | "oauthRefreshTokenHash">>;

export interface CalendarStoreConformanceHarness {
	createStore(): Promise<ICalendarStore>;
	/** Stores an account, in the place of the one with the same id. */
	saveAccount(account: CalendarAccount): Promise<void>;
	teardown(): Promise<void>;
	makeId(): string;
}

const REMOTE_CALENDAR_ID = "remote-calendar";

/**
 * What a commit to a connected calendar promises: an event and its change land
 * together or not at all, and whoever is too late writes nothing.
 */
export function calendarStoreConformance(
	harness: CalendarStoreConformanceHarness,
): void {
	describe("ICalendarStore conformance: connected calendars", () => {
		let store: ICalendarStore;
		let account: CalendarAccount;
		let calendar: CalendarCollectionItem;

		before(async () => {
			store = await harness.createStore();
		});

		after(() => harness.teardown());

		beforeEach(async () => {
			account = {
				accountId: harness.makeId(),
				accountConfigId: harness.makeId(),
				syncedServices: [AccountService.Calendar],
			};
			await harness.saveAccount(account);
			await connect();
			calendar = await storedCalendar();
		});

		const connect = () =>
			store.commit([
				{
					kind: "ConnectCalendar",
					calendar: {
						accountConfigId: account.accountConfigId,
						accountId: account.accountId,
						remoteCalendarId: REMOTE_CALENDAR_ID,
						displayName: "Harbour",
						color: "Cal2",
						timezone: "Europe/Amsterdam",
						readOnly: false,
						subscriptionEnabled: true,
					},
				},
			]);
		const calendars = () =>
			store.repos.calendarCollection.listByAccountConfig(
				account.accountConfigId,
			);
		const storedCalendar = async () => {
			const [stored] = await calendars();
			assert.ok(stored);
			return stored;
		};
		const update = (patch: UpdateCalendarCollectionInput): CalendarWrite => ({
			kind: "UpdateCollection",
			accountConfigId: calendar.accountConfigId,
			calendarId: calendar.calendarId,
			patch,
		});
		const idOf = (name: string) =>
			deriveCalendarObjectId(calendar.calendarId, name);
		const put = (name: string, summary: string): PutCalendarObjectWrite => ({
			kind: "PutObject",
			accountConfigId: calendar.accountConfigId,
			object: {
				calendarId: calendar.calendarId,
				resourceName: name,
				icalUid: `${name}@example.com`,
				icalData: summary,
				etag: `etag of ${summary}`,
				sequence: 0,
				summary,
				dtStart: "2026-08-26T09:00:00+00:00",
				dtEnd: "2026-08-26T10:00:00+00:00",
				allDay: false,
				zoneCertainty: ZoneCertainty.Explicit,
				status: CalendarEventStatus.Confirmed,
				transparency: CalendarTransparency.Opaque,
				hasRecurrence: false,
				expandedThrough: "",
			},
			occurrences: [
				{
					recurrenceId: "",
					startAt: "2026-08-26T09:00:00Z",
					endAt: "2026-08-26T10:00:00Z",
					allDay: false,
					summary,
					status: CalendarEventStatus.Confirmed,
					transparency: CalendarTransparency.Opaque,
				},
			],
		});
		const remove = (name: string): CalendarWrite => ({
			kind: "DeleteObject",
			accountConfigId: calendar.accountConfigId,
			calendarId: calendar.calendarId,
			calendarObjectId: idOf(name),
		});
		const changeOf = (
			name: string,
			overrides: Partial<PutCalendarChangeInput> = {},
		): PutCalendarChangeInput => ({
			calendarObjectId: idOf(name),
			calendarId: calendar.calendarId,
			resourceName: name,
			accountConfigId: calendar.accountConfigId,
			recurrenceId: "",
			changeId: harness.makeId(),
			kind: CalendarChangeKind.Put,
			state: CalendarChangeState.Pending,
			baseIcalData: "before",
			icalData: "after",
			reason: "",
			...overrides,
		});
		const putChange = (change: PutCalendarChangeInput): CalendarWrite => ({
			kind: "PutChange",
			change,
		});
		const dropChange = (name: string): CalendarWrite => ({
			kind: "DeleteChange",
			accountConfigId: calendar.accountConfigId,
			calendarObjectId: idOf(name),
		});
		const emptyCursor = (): CalendarWrite => ({
			kind: "EmptySyncCursor",
			accountConfigId: calendar.accountConfigId,
			calendarId: calendar.calendarId,
		});
		const asRead = (
			options: Partial<RequireConnectedCalendarWrite> = {},
		): RequireConnectedCalendarWrite => ({
			kind: "RequireConnectedCalendar",
			calendar,
			...options,
		});
		const eventAsRead = async (name: string): Promise<RequireEventWrite> => ({
			kind: "RequireEvent",
			accountConfigId: calendar.accountConfigId,
			calendarObjectId: idOf(name),
			object: await store.repos.calendarObject.find(
				calendar.calendarId,
				idOf(name),
			),
			change: await findChange(name),
		});
		const findChange = (name: string) =>
			store.repos.calendarChange.find(calendar.accountConfigId, idOf(name));
		const changes = () =>
			store.repos.calendarChange.list(calendar.accountConfigId);
		const summaries = async () =>
			(await store.repos.calendarObject.listByCalendar(calendar.calendarId))
				.map(({ summary }) => summary)
				.sort();
		const everything = async () => ({
			calendars: await calendars(),
			objects: (
				await store.repos.calendarObject.listByCalendar(calendar.calendarId)
			).sort((left, right) =>
				left.resourceName.localeCompare(right.resourceName),
			),
			occurrences: await store.repos.calendarEventIndex.listByStartRange(
				calendar.calendarId,
				"2026",
				"2027",
			),
			changes: await changes(),
		});
		const isTooLate = (error: unknown) =>
			error instanceof CalendarOvertakenError;
		const writesNothing = async (
			writes: readonly CalendarWrite[],
			rejection: (error: unknown) => boolean = isTooLate,
		) => {
			const stored = await everything();
			await assert.rejects(store.commit(writes), rejection);
			assert.deepEqual(await everything(), stored);
		};

		/** One read of the provider's changes, in the way its job commits it. */
		const readFrom = (read: CalendarCollectionItem) => {
			let { subscriptionFetchedAt } = read;
			return async (...writes: CalendarWrite[]) => {
				const fetchedAt = Math.max(Date.now(), subscriptionFetchedAt + 1);
				await store.commit([
					{
						kind: "RequireConnectedCalendar",
						calendar: { ...read, subscriptionFetchedAt },
						fetchedAt,
					},
					...writes,
				]);
				subscriptionFetchedAt = fetchedAt;
			};
		};

		describe("a calendar that the provider lists", () => {
			test("is stored with its account, and has no cursor yet", () => {
				assert.equal(calendar.source, CalendarSource.Connected);
				assert.equal(calendar.accountId, account.accountId);
				assert.equal(calendar.remoteCalendarId, REMOTE_CALENDAR_ID);
				assert.equal(calendar.displayName, "Harbour");
				assert.equal(calendar.color, "Cal2");
				assert.equal(calendar.timezone, "Europe/Amsterdam");
				assert.equal(calendar.subscriptionEnabled, true);
				assert.equal(calendar.readOnly, false);
				assert.equal(calendar.syncCursor, "");
				assert.equal(
					calendar.calendarId,
					deriveCalendarId(
						account.accountConfigId,
						connectedCalendarUrlSegment(account.accountId, REMOTE_CALENDAR_ID),
					),
				);
			});

			test("stays the one calendar, as it is, when it is listed again", async () => {
				await store.commit([
					asRead(),
					update({
						syncCursor: "cursor-1",
						subscriptionEnabled: false,
						readOnly: true,
					}),
				]);
				const stored = await calendars();

				await connect();

				assert.deepEqual(await calendars(), stored);
				assert.equal(stored[0]?.readOnly, true);
			});

			test("doesn't come back for an account that was removed or syncs no calendar", async () => {
				await store.commit([
					{
						kind: "DeleteCollection",
						accountConfigId: calendar.accountConfigId,
						calendarId: calendar.calendarId,
					},
				]);

				await harness.saveAccount({ ...account, deletedAt: Date.now() });
				await assert.rejects(connect(), isTooLate);
				await harness.saveAccount({
					...account,
					syncedServices: [AccountService.Mail],
				});
				await assert.rejects(connect(), isTooLate);

				assert.deepEqual(await calendars(), []);
			});
		});

		describe("an event and its change", () => {
			test("land together", async () => {
				const change = changeOf("ferry");
				await store.commit([
					asRead(),
					await eventAsRead("ferry"),
					put("ferry", "Ferry"),
					putChange(change),
				]);

				assert.deepEqual(await summaries(), ["Ferry"]);
				const { createdAt, updatedAt, ...stored } = (await findChange(
					"ferry",
				)) as CalendarChangeItem;
				assert.deepEqual(stored, { ...change, accountId: account.accountId });
				assert.ok(createdAt > 0 && updatedAt === createdAt);
			});

			test("go together, and the change of a delete stays without its event", async () => {
				await store.commit([put("ferry", "Ferry"), put("lock", "Lock")]);

				await store.commit([
					asRead(),
					await eventAsRead("ferry"),
					remove("ferry"),
					putChange(
						changeOf("ferry", {
							kind: CalendarChangeKind.Delete,
							icalData: "",
						}),
					),
				]);

				assert.deepEqual(await summaries(), ["Lock"]);
				assert.equal((await findChange("ferry"))?.kind, "Delete");
			});

			test("leave nothing at all when the commit stops at its last write", async () => {
				await store.commit([
					put("ferry", "Ferry"),
					putChange(changeOf("ferry")),
				]);
				const orphan = put("orphan", "Orphan");

				await writesNothing(
					[
						asRead({ fetchedAt: calendar.subscriptionFetchedAt + 1 }),
						put("ferry", "Ferry, later"),
						put("lock", "Lock"),
						putChange(changeOf("lock")),
						dropChange("ferry"),
						update({ syncCursor: "cursor-1" }),
						{
							...orphan,
							object: { ...orphan.object, calendarId: harness.makeId() },
						},
					],
					(error) => !isTooLate(error),
				);
			});

			test("aren't stored for a calendar that doesn't exist", async () => {
				await writesNothing(
					[putChange(changeOf("ferry", { calendarId: harness.makeId() }))],
					() => true,
				);
			});
		});

		describe("a change", () => {
			test("takes the place of the earlier one of its event, whole", async () => {
				await store.commit([
					putChange(
						changeOf("ferry", {
							attempt: {
								writeId: harness.makeId(),
								version: "7",
								icalData: "sent",
								sentAgain: false,
							},
							reason: "refused",
						}),
					),
				]);
				const first = await findChange("ferry");
				assert.equal(first?.attempt?.version, "7");

				const second = changeOf("ferry");
				await store.commit([putChange(second)]);

				const [stored, ...others] = await changes();
				assert.deepEqual(others, []);
				assert.equal(stored?.changeId, second.changeId);
				assert.equal(stored?.attempt, undefined);
				assert.equal(stored?.reason, "");
				assert.equal(stored?.createdAt, first.createdAt);
				assert.ok(stored.updatedAt > first.updatedAt);
			});

			test("has another updatedAt after every write, however fast", async () => {
				await store.commit([
					putChange(changeOf("ferry")),
					putChange(changeOf("ferry")),
				]);
				const change = await findChange("ferry");
				assert.ok(change && change.updatedAt > change.createdAt);
			});

			test("is found for its own person and account only", async () => {
				await store.commit([putChange(changeOf("ferry"))]);
				const { calendarChange } = store.repos;
				const other = harness.makeId();

				assert.equal(await calendarChange.find(other, idOf("ferry")), null);
				assert.deepEqual(await calendarChange.list(other), []);
				assert.deepEqual(
					await calendarChange.list(calendar.accountConfigId, other),
					[],
				);
				assert.equal(
					(
						await calendarChange.list(
							calendar.accountConfigId,
							account.accountId,
						)
					).length,
					1,
				);
			});

			test("is counted for its own person and account only", async () => {
				const first = account.accountId;
				await store.commit([
					putChange(changeOf("ferry")),
					putChange(changeOf("lock")),
				]);
				account = { ...account, accountId: harness.makeId() };
				await harness.saveAccount(account);
				await connect();
				const second = (await calendars()).find(
					({ accountId }) => accountId === account.accountId,
				);
				assert.ok(second);
				calendar = second;
				await store.commit([putChange(changeOf("ferry"))]);
				const { calendarChange } = store.repos;

				assert.deepEqual(
					await calendarChange.countByAccount(calendar.accountConfigId),
					new Map([
						[first, 2],
						[account.accountId, 1],
					]),
				);
				assert.deepEqual(
					await calendarChange.countByAccount(harness.makeId()),
					new Map(),
				);
			});

			test("goes with its calendar, unless the calendar has to be without one", async () => {
				const takeAway: CalendarWrite = {
					kind: "DeleteCollection",
					accountConfigId: calendar.accountConfigId,
					calendarId: calendar.calendarId,
				};
				await store.commit([asRead({ withoutChanges: true })]);
				await store.commit([
					put("ferry", "Ferry"),
					putChange(changeOf("ferry")),
				]);
				await writesNothing([asRead({ withoutChanges: true }), takeAway]);

				await store.commit([asRead(), takeAway]);
				assert.deepEqual(await calendars(), []);
				assert.deepEqual(await changes(), []);
			});
		});

		describe("taking the sign-in off an account", () => {
			const removeSignIn = (...changeIds: string[]): CalendarWrite => ({
				kind: "RemoveSignIn",
				accountConfigId: account.accountConfigId,
				accountId: account.accountId,
				changeIds,
			});

			test("takes its calendars and their open changes, and no other", async () => {
				const own = await store.repos.calendarCollection.create({
					accountConfigId: account.accountConfigId,
					urlSegment: "own",
					displayName: "Own",
					color: "Cal1",
					timezone: "Europe/Amsterdam",
				});
				const { changeId, ...change } = changeOf("ferry");
				const first = harness.makeId();
				await store.commit([
					put("ferry", "Ferry"),
					putChange({ ...change, changeId: first }),
				]);
				// Edited again: the same change, under another id.
				await store.commit([putChange({ ...change, changeId })]);
				const other = calendar;
				account = { ...account, accountId: harness.makeId() };
				await harness.saveAccount(account);
				await connect();
				account = { ...account, accountId: other.accountId };

				await writesNothing([removeSignIn()]);
				await writesNothing([removeSignIn(first)]);
				await store.commit([removeSignIn(changeId)]);

				const left = await calendars();
				assert.equal(left.length, 2);
				assert.ok(left.some(({ calendarId }) => calendarId === own.calendarId));
				assert.ok(
					!left.some(({ calendarId }) => calendarId === other.calendarId),
				);
				assert.deepEqual(await changes(), []);
				assert.deepEqual(
					await store.repos.calendarObject.listByCalendar(other.calendarId),
					[],
				);
			});

			test("takes nothing when its mail uses the sign-in, or when it was removed", async () => {
				for (const now of [
					{ authType: AccountAuthType.Oauth },
					{ deletedAt: Date.now() },
				]) {
					await harness.saveAccount({ ...account, ...now });
					await writesNothing([removeSignIn()]);
				}
			});
		});

		test("a calendar that is off can be taken away, unless it was turned on since", async () => {
			const turn = (subscriptionEnabled: boolean) =>
				store.commit([update({ subscriptionEnabled })]);
			await turn(false);
			const takeAway: CalendarWrite[] = [
				asRead({ calendar: await storedCalendar(), withoutChanges: true }),
				{
					kind: "DeleteCollection",
					accountConfigId: calendar.accountConfigId,
					calendarId: calendar.calendarId,
				},
			];

			await turn(true);
			await writesNothing(takeAway);
			await turn(false);
			await store.commit(takeAway);

			assert.deepEqual(await calendars(), []);
		});

		describe("a job that is too late writes nothing", () => {
			const work = () => [put("lock", "Lock"), putChange(changeOf("lock"))];

			const sinceItRead: Record<string, () => Promise<unknown>> = {
				"the calendar was turned off": () =>
					store.commit([update({ subscriptionEnabled: false })]),
				"the calendar got another time zone": () =>
					store.commit([update({ timezone: "Europe/Lisbon" })]),
				"the calendar was taken away": () =>
					store.repos.calendarCollection.delete(
						calendar.accountConfigId,
						calendar.calendarId,
					),
				"the account was removed": () =>
					harness.saveAccount({ ...account, deletedAt: Date.now() }),
				"the account stopped syncing its calendar": () =>
					harness.saveAccount({
						...account,
						syncedServices: [AccountService.Mail],
					}),
			};
			for (const [what, happens] of Object.entries(sinceItRead)) {
				test(`when ${what}`, async () => {
					await happens();
					await writesNothing([asRead(), ...work()]);
				});
			}

			test("when the account got another sign-in and the work was for that one", async () => {
				const signedInWith = (oauthRefreshTokenHash: string) =>
					harness.saveAccount({ ...account, oauthRefreshTokenHash });
				const refreshTokenHash = "first";
				await signedInWith(refreshTokenHash);
				await store.commit([asRead({ refreshTokenHash })]);

				await signedInWith("second");

				await writesNothing([asRead({ refreshTokenHash }), ...work()]);
				await store.commit([asRead(), ...work()]);
			});

			test("when the calendar was made again", async () => {
				await writesNothing([
					asRead({
						calendar: { ...calendar, createdAt: calendar.createdAt - 1 },
					}),
					...work(),
				]);
			});

			const sinceTheProviderWasAsked: Record<string, () => Promise<unknown>> = {
				"another read moved the cursor": () =>
					store.commit([update({ syncCursor: "cursor-1" })]),
				"another read stored something and isn't done": () =>
					readFrom(calendar)(put("ferry", "Ferry")),
				"the cursor was emptied while it was empty": () =>
					store.commit([emptyCursor()]),
			};
			for (const [what, happens] of Object.entries(sinceTheProviderWasAsked)) {
				test(`when ${what}`, async () => {
					await happens();
					await writesNothing([
						asRead({ fetchedAt: Date.now() + 60_000 }),
						...work(),
					]);
					// A person's edit doesn't depend on what was read at the provider.
					await store.commit([asRead(), ...work()]);
				});
			}

			const sinceTheEventWasRead: Record<string, () => Promise<unknown>> = {
				"the event was edited": () =>
					store.commit([put("ferry", "Ferry, moved")]),
				"the event was deleted": () => store.commit([remove("ferry")]),
				"the change was replaced": () =>
					store.commit([putChange(changeOf("ferry"))]),
				"a write of the change was started": async () => {
					const change = await findChange("ferry");
					assert.ok(change);
					await store.commit([
						putChange({
							...change,
							attempt: {
								writeId: harness.makeId(),
								version: "7",
								icalData: "sent",
								sentAgain: false,
							},
						}),
					]);
				},
				"the change was settled": () => store.commit([dropChange("ferry")]),
			};
			for (const [what, happens] of Object.entries(sinceTheEventWasRead)) {
				test(`when ${what}`, async () => {
					await store.commit([
						put("ferry", "Ferry"),
						putChange(changeOf("ferry")),
					]);
					const read = await eventAsRead("ferry");
					await store.commit([read]);
					await happens();
					await writesNothing([
						asRead(),
						read,
						put("ferry", "Ferry, too late"),
						...work(),
					]);
				});
			}

			test("when its commit wouldn't show that it stored something", async () => {
				const fetchedAt = calendar.subscriptionFetchedAt;
				await writesNothing([asRead({ fetchedAt }), ...work()]);
			});

			test("when a newer change has the same updatedAt", async () => {
				await store.commit([putChange(changeOf("ferry"))]);
				const read = await eventAsRead("ferry");
				assert.ok(read.change);
				await writesNothing([
					{ ...read, change: { ...read.change, changeId: harness.makeId() } },
					...work(),
				]);
			});

			test("when the event or its change was made since", async () => {
				const [event, change] = [
					await eventAsRead("ferry"),
					await eventAsRead("lock"),
				];
				await store.commit([
					put("ferry", "Ferry"),
					putChange(changeOf("lock")),
				]);

				await writesNothing([event, put("ferry", "Too late")]);
				await writesNothing([change, put("lock", "Too late")]);
			});
		});

		describe("two at the same time", () => {
			const oneOf = async (...jobs: Promise<unknown>[]) => {
				const outcomes = await Promise.allSettled(jobs);
				const failures = outcomes.flatMap((outcome) =>
					outcome.status === "rejected" ? [outcome.reason] : [],
				);
				assert.equal(failures.length, jobs.length - 1);
				assert.ok(failures.every(isTooLate));
				return outcomes.findIndex(({ status }) => status === "fulfilled");
			};

			test("one of two reads from the same cursor stores its events", async () => {
				const winner = await oneOf(
					...["A", "B"].map((name) =>
						readFrom(calendar)(
							put("ferry", `Ferry ${name}`),
							update({ syncCursor: `cursor-${name}` }),
						),
					),
				);

				const name = ["A", "B"][winner];
				assert.deepEqual(await summaries(), [`Ferry ${name}`]);
				assert.equal((await storedCalendar()).syncCursor, `cursor-${name}`);
			});

			test("one of two jobs starts the write of a change", async () => {
				await store.commit([putChange(changeOf("ferry"))]);
				const change = await findChange("ferry");
				assert.ok(change);
				const read = await eventAsRead("ferry");
				const writeIds = [harness.makeId(), harness.makeId()];

				const winner = await oneOf(
					...writeIds.map((writeId) =>
						store.commit([
							asRead(),
							read,
							putChange({
								...change,
								attempt: {
									writeId,
									version: "7",
									icalData: "sent",
									sentAgain: false,
								},
							}),
						]),
					),
				);

				const stored = await findChange("ferry");
				assert.equal(stored?.attempt?.writeId, writeIds[winner]);
			});

			test("a person's edit and a read never overwrite each other", async () => {
				await store.commit([put("ferry", "Ferry")]);
				const read = await eventAsRead("ferry");

				const winner = await oneOf(
					store.commit([
						asRead(),
						read,
						put("ferry", "Ferry, by the person"),
						putChange(changeOf("ferry")),
					]),
					readFrom(calendar)(
						read,
						put("ferry", "Ferry, by the provider"),
						update({ syncCursor: "cursor-1" }),
					),
				);

				const person = winner === 0;
				assert.deepEqual(await summaries(), [
					person ? "Ferry, by the person" : "Ferry, by the provider",
				]);
				assert.equal((await changes()).length, person ? 1 : 0);
				assert.equal(
					(await storedCalendar()).syncCursor,
					person ? "" : "cursor-1",
				);
			});

			test("an edit of another event doesn't stop a read", async () => {
				const commit = readFrom(calendar);
				await commit(put("ferry", "Ferry"));
				await store.commit([
					asRead(),
					await eventAsRead("lock"),
					put("lock", "Lock"),
					putChange(changeOf("lock")),
				]);
				await commit(
					put("bridge", "Bridge"),
					update({ syncCursor: "cursor-1" }),
				);

				assert.deepEqual(await summaries(), ["Bridge", "Ferry", "Lock"]);
				assert.equal((await changes()).length, 1);
			});
		});

		describe("a read in more than one commit", () => {
			test("that stops halfway keeps the old cursor, and doubles nothing when it runs again", async () => {
				await readFrom(calendar)(put("ferry", "Ferry"));
				assert.equal((await storedCalendar()).syncCursor, "");

				const again = readFrom(await storedCalendar());
				await again(put("ferry", "Ferry"));
				await again(put("lock", "Lock"), update({ syncCursor: "cursor-1" }));

				assert.deepEqual(await summaries(), ["Ferry", "Lock"]);
				assert.equal((await storedCalendar()).syncCursor, "cursor-1");
			});

			test("loses no later version to a read that asked the provider earlier", async () => {
				await store.commit([put("ferry", "Ferry"), put("lock", "Lock")]);
				const earlier = readFrom(await storedCalendar());
				await earlier(put("bridge", "Bridge"));

				// Another job asks again, and finds one event moved and one deleted.
				const later = readFrom(await storedCalendar());
				await later(put("ferry", "Ferry, moved"), remove("lock"));
				// Both events are now as this job finds them in the store.
				await assert.rejects(
					earlier(
						await eventAsRead("ferry"),
						put("ferry", "Ferry"),
						await eventAsRead("lock"),
						put("lock", "Lock"),
					),
					isTooLate,
				);
				await later(update({ syncCursor: "cursor-1" }));

				assert.deepEqual(await summaries(), ["Bridge", "Ferry, moved"]);
				await assert.rejects(earlier(), isTooLate);
				assert.equal((await storedCalendar()).syncCursor, "cursor-1");
			});
		});
	});
}
