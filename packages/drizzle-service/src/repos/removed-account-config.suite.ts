import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
	AccountRemovedError,
	CalendarOvertakenError,
} from "@remit/data-ports/errors";
import {
	connectedCalendarUrlSegment,
	deriveCalendarId,
} from "@remit/data-ports/id";
import { randomId } from "../id.js";
import * as appTables from "../schema-sets/app.js";
import {
	composeSqliteRepositories,
	type SqliteRepositories,
} from "../sqlite-repositories.js";
import { savedAccountConfig } from "../test-sqlite.js";
import type { OpenTestStores } from "../test-stores.js";
import { messageObjectsInMemory } from "./message-objects.js";

export const removedAccountConfigSuite = (open: OpenTestStores): void => {
	describe("what belongs to a Remit account needs that account", () => {
		let stores: Awaited<ReturnType<OpenTestStores>>["stores"];
		let close: () => Promise<void>;
		let repos: SqliteRepositories;

		before(async () => {
			({ stores, close } = await open());
			repos = composeSqliteRepositories(stores, messageObjectsInMemory());
		});

		after(() => close());

		const everything = async (): Promise<string> =>
			JSON.stringify(
				await Promise.all(
					Object.values(appTables).map((table) =>
						stores.app.db.select().from(table),
					),
				),
			);

		const calendarOf = (accountConfigId: string) => ({
			accountConfigId,
			urlSegment: "trips",
			displayName: "Trips",
		});

		const writesOf = (
			accountConfigId: string,
		): Record<string, () => Promise<unknown>> => ({
			"a calendar": () =>
				repos.calendarCollection.create(calendarOf(accountConfigId)),
			"a calendar of its own": () =>
				repos.calendarCollection.createExclusive({
					...calendarOf(accountConfigId),
					urlSegment: "work",
				}),
			"a setting": () =>
				repos.accountSetting.upsert({
					accountConfigId,
					name: "SpamPlacement",
					value: { kind: "String", value: "Spam" },
				}),
			"a mailbox": () =>
				repos.account.create({
					accountConfigId,
					username: "person@example.com",
					email: "person@example.com",
					imapHost: "imap.example.com",
					imapPort: 993,
					imapTls: true,
					imapStartTls: false,
					isActive: true,
					connectionState: "authenticated",
				}),
			"an export": () =>
				repos.accountExportRequest.create({
					accountConfigId,
					userId: "person",
					state: "Pending",
				}),
		});

		const importOf = (accountConfigId: string) =>
			repos.configImport.create(
				{ accountConfigId, schemaVersion: 1, document: {}, unresolvedRefs: [] },
				[],
			);

		const remove = (accountConfigId: string) =>
			repos.accountConfig.update(accountConfigId, {
				state: "deleting",
				deletedAt: 1,
			});

		const REMOVALS: Record<string, () => Promise<string>> = {
			"being removed": async () => {
				const accountConfigId = await savedAccountConfig(stores.app.db);
				await remove(accountConfigId);
				return accountConfigId;
			},
			"not there": async () => randomId(),
		};

		for (const [state, given] of Object.entries(REMOVALS)) {
			test(`one that is ${state} gets nothing new`, async () => {
				const accountConfigId = await given();
				const before = await everything();

				for (const [name, write] of Object.entries(writesOf(accountConfigId)))
					await assert.rejects(write(), AccountRemovedError, name);
				await assert.rejects(importOf(accountConfigId));
				assert.deepEqual(
					await repos.accountSetting.claimDailyCount({
						accountConfigId,
						name: "ClassificationUsage",
						date: "2026-12-26",
						limit: 5,
					}),
					{ state: "AtLimit" },
				);

				assert.equal(await everything(), before);
			});
		}

		test("one that stays gets all of it, also beside one that is being removed", async () => {
			await REMOVALS["being removed"]?.();
			const accountConfigId = await savedAccountConfig(stores.app.db);

			for (const write of Object.values(writesOf(accountConfigId)))
				assert.ok(await write());
			assert.ok(await importOf(accountConfigId));
		});

		/** A mailbox with a connected calendar, and what stores a change in it. */
		const connected = async (accountConfigId: string) => {
			const { accountId } = await repos.account.create({
				accountConfigId,
				username: "person@example.com",
				email: "person@example.com",
				imapHost: "imap.example.com",
				imapPort: 993,
				imapTls: true,
				imapStartTls: false,
				isActive: true,
				connectionState: "authenticated",
				syncedServices: ["Mail", "Calendar"],
			});
			const urlSegment = connectedCalendarUrlSegment(accountId, "team");
			await repos.calendarStore.commit([
				{
					kind: "ConnectCalendar",
					calendar: {
						accountConfigId,
						accountId,
						remoteCalendarId: "team",
						displayName: "Team",
						color: "Cal1",
						timezone: "Europe/Amsterdam",
						readOnly: false,
						subscriptionEnabled: true,
					},
				},
			]);
			return async (changeId = randomId()): Promise<string> => {
				await repos.calendarStore.commit([
					{
						kind: "PutChange",
						change: {
							calendarObjectId: randomId(),
							calendarId: deriveCalendarId(accountConfigId, urlSegment),
							resourceName: changeId,
							accountConfigId,
							recurrenceId: "",
							changeId,
							kind: "Put",
							state: "Pending",
							baseIcalData: "",
							icalData: "BEGIN:VCALENDAR",
							reason: "",
						},
					},
				]);
				return changeId;
			};
		};

		test("one is only removed with the open changes that were seen, and gets no other after that", async () => {
			const { calendarChange } = repos.calendarStore.repos;
			const accountConfigId = await savedAccountConfig(stores.app.db);
			const other = await savedAccountConfig(stores.app.db);
			const [change, changeElsewhere] = [
				await connected(accountConfigId),
				await connected(accountConfigId),
			];
			const seen = [await change(), await changeElsewhere()];
			const kept = await (await connected(other))();
			const removeWith = (changeIds: string[]) =>
				repos.calendarStore.commit([
					{ kind: "RemoveAccountConfig", accountConfigId, changeIds },
				]);

			const before = await everything();
			for (const changeIds of [[], seen.slice(1), [kept]])
				await assert.rejects(removeWith(changeIds), CalendarOvertakenError);
			assert.equal(await everything(), before);

			await removeWith(seen);

			assert.deepEqual(await calendarChange.list(accountConfigId), []);
			const { deletedAt } = await repos.accountConfig.get(accountConfigId);
			assert.ok(deletedAt);
			assert.equal((await calendarChange.list(other)).length, 1);
			assert.equal((await repos.accountConfig.get(other)).deletedAt, undefined);
			const after = await everything();
			await assert.rejects(change(), CalendarOvertakenError);
			assert.equal(await everything(), after);
		});

		test("a calendar that is gone gets no address and no task", async () => {
			const accountConfigId = await savedAccountConfig(stores.app.db);
			const { calendarId } = await repos.calendarCollection.create(
				calendarOf(accountConfigId),
			);
			const writes = [
				() =>
					repos.calendarFeedToken.put({
						accountConfigId,
						calendarId,
						tokenHash: "a".repeat(64),
					}),
				() =>
					repos.calendarTask.create({
						calendarId,
						resourceName: "pack.ics",
						icalUid: "pack",
						icalData: "BEGIN:VCALENDAR",
						etag: "1",
						summary: "Pack",
						description: "",
						due: "",
						dueAt: "",
						allDay: false,
						completed: false,
					}),
			];
			for (const write of writes) assert.ok(await write());
			await repos.calendarStore.commit([
				{ kind: "DeleteCollection", accountConfigId, calendarId },
			]);
			const before = await everything();

			const [address, task] = writes;
			await assert.rejects(address(), { name: "NotFoundError" });
			await assert.rejects(task(), CalendarOvertakenError);

			assert.equal(await everything(), before);
		});
	});
};
