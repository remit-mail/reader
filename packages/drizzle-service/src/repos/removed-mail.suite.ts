import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type {
	CalendarSuggestionItem,
	CreateMessageInput,
	RemovedMail,
} from "@remit/data-ports";
import {
	CalendarSuggestionState,
	MessageSystemFlag,
	SyncWarningStage,
} from "@remit/domain-enums";
import type { SqliteStores } from "../databases.js";
import { randomId } from "../id.js";
import { messageSearchTextTable } from "../schema/message-data.js";
import {
	composeSqliteRepositories,
	type SqliteRepositories,
} from "../sqlite-repositories.js";
import { savedAccount } from "../test-sqlite.js";
import type { OpenTestStores } from "../test-stores.js";
import { messageObjectsInMemory } from "./message-objects.js";

const { Pending, Accepted, Superseded } = CalendarSuggestionState;
const LATER = Number.MAX_SAFE_INTEGER;

export const removedMailSuite = (open: OpenTestStores): void => {
	describe("what a removed mail takes along", () => {
		const accountConfigId = randomId();
		let stores: SqliteStores;
		let close: () => Promise<void>;
		let repos: SqliteRepositories;
		/** Another writer that lands after the reads of a delete, right before its commit. */
		let beforeCommit: (() => Promise<unknown>) | undefined;

		before(async () => {
			({ stores, close } = await open());
			const { mail } = stores;
			repos = composeSqliteRepositories(
				{
					...stores,
					mail: {
						...mail,
						batch: async (items) => {
							const other = beforeCommit;
							beforeCommit = undefined;
							await other?.();
							return mail.batch(items);
						},
					},
				},
				messageObjectsInMemory(),
			);
		});

		after(() => close());

		/** A labelled mail with an invitation in each of these states. */
		const mailIn = async (
			mailboxId: string,
			uid: number,
			states: CalendarSuggestionItem["state"][] = [Pending, Accepted],
			placement: Partial<CreateMessageInput> = {},
		): Promise<string> => {
			const messageId = randomId();
			await repos.message.create({
				messageId,
				mailboxId,
				uid,
				sequenceNumber: uid,
				rfc822Size: 1,
				internalDate: 1,
				...placement,
			});
			await repos.threadMessage.create({
				accountConfigId,
				threadId: randomId(),
				messageId,
				mailboxId,
				uid,
				referenceOrder: 0,
				internalDate: 1,
				sentDate: 1,
				isRead: false,
				isDeleted: false,
				hasAttachment: false,
				hasStars: false,
			});
			await repos.messageLabel.apply({
				messageId,
				labelId: randomId(),
				accountConfigId,
			});
			for (const state of states) {
				const { suggestionId } = await repos.calendarSuggestion.put({
					accountConfigId,
					messageId,
					bodyPartId: randomId(),
					icalUid: randomId(),
					sequence: 0,
					method: "Request",
					source: "IcalendarPart",
					summary: "",
					dtStart: "2026-01-01T10:00:00Z",
					dtEnd: "2026-01-01T11:00:00Z",
					endsAtUtc: "2026-01-01T11:00:00Z",
					allDay: false,
					location: "",
					organizer: "",
					zoneCertainty: "Explicit",
					icalData: "",
				});
				await repos.calendarSuggestion.settle(accountConfigId, suggestionId, {
					state,
					acceptedCalendarObjectId: "",
				});
			}
			return messageId;
		};

		const leftOf = async (messageId: string) => ({
			labels: (await repos.messageLabel.listByMessageId(messageId)).length,
			invitations: (
				await repos.calendarSuggestion.listByMessage(accountConfigId, messageId)
			)
				.map(({ state }) => state)
				.sort(),
		});

		const NOTHING = { labels: 0, invitations: [] };
		const EVERYTHING = { labels: 1, invitations: [Accepted, Pending] };

		test("a mail that is gone leaves nothing, and the mail beside it keeps everything", async () => {
			const gone = await mailIn("trash", 1);
			const beside = await mailIn("trash", 2);

			await repos.message.deleteMany([gone], "Gone");

			assert.deepEqual(await leftOf(gone), NOTHING);
			assert.deepEqual(await leftOf(beside), EVERYTHING);
		});

		test("a mail that may return keeps its labels, its answers and a card that a newer one replaced", async () => {
			const messageId = await mailIn("inbox", 1, [
				Pending,
				Accepted,
				Superseded,
			]);

			await repos.message.deleteMany([messageId], "MayReturn");

			assert.deepEqual(await repos.message.get([messageId]), []);
			assert.deepEqual(await leftOf(messageId), {
				labels: 1,
				invitations: [Accepted, Superseded],
			});
		});

		for (const mail of ["Gone", "MayReturn"] as RemovedMail[]) {
			test(`a delete that lost the row takes nothing when the mail is ${mail}`, async () => {
				const messageId = await mailIn("inbox", 1);

				await repos.message.deleteErased(
					"inbox",
					[{ messageId, uid: 2 }],
					mail,
				);

				assert.deepEqual(await leftOf(messageId), EVERYTHING);
			});
		}

		const folder = async (fullPath: string): Promise<string> => {
			await savedAccount(stores.app.db, "account");
			const created = await repos.mailbox.create({
				accountId: "account",
				namespacePrefix: "",
				hierarchyDelimiter: "/",
				fullPath,
				uidValidity: 1,
				uidNext: 1,
				highestModseq: "0",
				messageCount: 0,
				unseenCount: 0,
				deletedCount: 0,
				totalSize: 0,
				lastSyncUid: 0,
				highWaterMarkUid: 0,
				lastMessageSyncAt: 0,
				statusRefused: false,
			});
			assert.equal(created.outcome, "Created");
			return created.mailbox.mailboxId;
		};

		test("a folder that goes leaves the traces of the mail that still stood in it", async () => {
			const mailboxId = await folder("Old");
			const left = await mailIn(mailboxId, 2);
			await repos.mailbox.deleteMailboxWithMail("account", mailboxId);

			assert.deepEqual(await repos.message.get([left]), []);
			assert.deepEqual(await leftOf(left), {
				labels: 1,
				invitations: [Accepted],
			});
		});

		const isThere = async (messageId: string) =>
			(await repos.message.get([messageId])).length > 0;

		const wait = (messageId: string, mailboxId: string, flagName: string) =>
			repos.flagPush.put({
				messageId,
				flagName,
				accountId: "account",
				accountConfigId,
				mailboxId,
				operation: "add",
			});

		test("letting go takes the mail from before a date, and keeps its labels and answers", async () => {
			const mailboxId = await folder("Limited");
			const older = await mailIn(mailboxId, 1, undefined, { internalDate: 9 });
			const atTheDate = await mailIn(mailboxId, 2, undefined, {
				internalDate: 10,
			});
			const elsewhere = await mailIn(await folder("Other"), 1);
			assert.equal(await repos.message.hasMailToLetGo(mailboxId, 10), true);

			assert.equal(await repos.message.letGo(mailboxId, 100, LATER, 10), 1);

			assert.equal(await isThere(older), false);
			assert.deepEqual(
				await repos.threadMessage.findAllByMessageId(accountConfigId, older),
				[],
			);
			assert.deepEqual(await leftOf(older), {
				labels: 1,
				invitations: [Accepted],
			});
			assert.deepEqual(
				await repos.message.idsWithTraces(accountConfigId, [older, "bare"]),
				new Set([older]),
			);
			assert.ok((await isThere(atTheDate)) && (await isThere(elsewhere)));
			assert.equal(await repos.message.letGo(mailboxId, 100, LATER, 10), 0);
			assert.equal(await repos.message.hasMailToLetGo(mailboxId, 10), false);
		});

		test("letting go without a date takes all mail of the folder, in batches", async () => {
			const mailboxId = await folder("Off");
			await mailIn(mailboxId, 0);
			await mailIn(mailboxId, 2, undefined, { internalDate: Date.now() });
			const hidden = await mailIn(mailboxId, 3);
			await repos.message.hide(mailboxId, [hidden]);
			const [place] = await repos.message.placesOf([hidden]);
			assert.ok(place);
			// The server no longer had it, so nothing waits any more.
			await repos.message.leaveToRounds(place);

			assert.equal(await repos.message.letGo(mailboxId, 2, LATER), 2);
			assert.equal(await repos.message.letGo(mailboxId, 2, LATER), 1);

			assert.deepEqual(await repos.message.listAllByMailbox(mailboxId), []);
		});

		test("forgetting the positions tells which folders still hold mail, also one that is gone", async () => {
			const listed = () => repos.mailbox.listNeverReadWithMail("account");
			const read = await folder("Read");
			const gone = await folder("Gone");
			const empty = await folder("Empty");
			for (const mailboxId of [read, gone, empty]) {
				await repos.mailbox.update("account", mailboxId, {
					uidNext: 9,
					lastSyncUid: 1,
					highWaterMarkUid: 8,
					highestModseq: "7",
				});
			}
			await mailIn(read, 1);
			await mailIn(gone, 1);
			const seen = await repos.mailbox.get("account", read);
			await repos.mailbox.deleteOnceEmpty(
				await repos.mailbox.get("account", gone),
			);
			const before = await listed();
			assert.ok(![read, gone, empty].some((id) => before.includes(id)));

			await repos.mailbox.forgetPositions("account");

			assert.equal(
				await repos.mailbox.savePosition(seen, { highWaterMarkUid: 9 }),
				false,
			);
			const { uidNext, lastSyncUid, highWaterMarkUid, highestModseq } =
				await repos.mailbox.get("account", read);
			assert.deepEqual(
				[uidNext, lastSyncUid, highWaterMarkUid, highestModseq],
				[1, 0, 0, "0"],
			);
			assert.deepEqual(
				(await listed())
					.filter((id) => [read, gone, empty].includes(id))
					.sort(),
				[read, gone].sort(),
			);
		});

		test("mail with a change that waits stays until that is done", async () => {
			const mailboxId = await folder("Busy");
			const target = await folder("Target");
			const moving = await mailIn(mailboxId, 1);
			await repos.message.listIn(moving, mailboxId, target);
			const erasing = await mailIn(mailboxId, 2);
			await repos.message.hide(mailboxId, [erasing]);
			const read = await mailIn(mailboxId, 3);
			const starred = await mailIn(mailboxId, 4);
			const changes = [
				await wait(read, mailboxId, MessageSystemFlag.Seen),
				await wait(starred, mailboxId, MessageSystemFlag.Flagged),
			];

			for (const before of [10, undefined]) {
				assert.equal(
					await repos.message.letGo(mailboxId, 100, LATER, before),
					0,
				);
				assert.equal(
					await repos.message.hasMailToLetGo(mailboxId, before),
					false,
				);
			}
			for (const messageId of [moving, erasing, read, starred]) {
				assert.deepEqual(await leftOf(messageId), EVERYTHING);
			}

			await repos.message.saveMoved(
				moving,
				{ mailboxId, uid: 1 },
				{ mailboxId: target, uid: 1 },
			);
			await repos.message.listBack(erasing, mailboxId, "delete");
			for (const change of changes) await repos.flagPush.delete(change);

			assert.equal(await repos.message.letGo(mailboxId, 100, LATER, 10), 3);
			assert.equal(await repos.message.letGo(target, 100, LATER, 10), 1);
		});

		test("mail that changed since the job began stays, also when nothing waits any more", async () => {
			const mailboxId = await folder("Undone");
			const target = await folder("Undone target");
			const undone = await mailIn(mailboxId, 1);
			const [mail] = await repos.message.get([undone]);
			assert.ok(mail);
			await repos.message.listIn(undone, mailboxId, target);
			await repos.message.listIn(undone, target, mailboxId);

			assert.equal(
				await repos.message.letGo(mailboxId, 100, mail.updatedAt - 1, 10),
				0,
			);
			assert.equal(await repos.message.hasMailToLetGo(mailboxId, 10), true);
			assert.equal(await repos.message.letGo(mailboxId, 100, LATER, 10), 1);
		});

		for (const change of ["move", "erase", "star"]) {
			test(`a ${change} that starts right before the commit keeps its mail whole`, async () => {
				const mailboxId = await folder(`Late ${change}`);
				const target = await folder(`Late target ${change}`);
				const changed = await mailIn(mailboxId, 1);
				await repos.message.setSearchText(changed, "words");
				const beside = await mailIn(mailboxId, 2);
				const warning = {
					accountConfigId,
					accountId: "account",
					mailboxId,
					uidValidity: 1,
					uid: 1,
					stage: SyncWarningStage.Body,
				};
				await repos.syncWarning.recordFailures([warning]);
				beforeCommit = async () => {
					if (change === "move") {
						await repos.message.listIn(changed, mailboxId, target);
					}
					if (change === "erase") {
						await repos.message.hide(mailboxId, [changed]);
					}
					if (change === "star") {
						await wait(changed, mailboxId, MessageSystemFlag.Flagged);
					}
				};

				assert.equal(await repos.message.letGo(mailboxId, 100, LATER, 10), 1);

				assert.equal(await isThere(beside), false);
				assert.equal(await isThere(changed), true);
				assert.deepEqual(await leftOf(changed), EVERYTHING);
				const listings = await repos.threadMessage.findAllByMessageId(
					accountConfigId,
					changed,
				);
				assert.equal(listings.length, 1);
				const texts = await stores.mail.db
					.select()
					.from(messageSearchTextTable);
				assert.ok(texts.some(({ messageId }) => messageId === changed));
				const warnings = await repos.syncWarning.listByMailboxId(mailboxId);
				assert.equal(warnings.length, 1);
			});
		}

		test("the warnings and the quarantine of the mail go too, those of other mail stay", async () => {
			const mailboxId = await folder("Broken");
			const other = await folder("Also broken");
			await mailIn(mailboxId, 1);
			await mailIn(mailboxId, 2, undefined, { internalDate: 10 });
			await mailIn(other, 1);
			const places = [
				{ mailboxId, uid: 1 },
				{ mailboxId, uid: 2 },
				{ mailboxId: other, uid: 1 },
			];
			for (const place of places) {
				const key = {
					...place,
					accountConfigId,
					accountId: "account",
					uidValidity: 1,
				};
				await repos.syncWarning.recordFailures([
					{ ...key, stage: SyncWarningStage.Body },
				]);
				await repos.quarantine.upsert({
					...key,
					mailboxPath: "Broken",
					quarantinedAt: place.uid,
					attempts: 1,
					failureStage: "BodyParse",
					failureCode: "UnreadableBody",
					failureMessage: "no",
					workerVersion: "test",
					structure: [],
				});
			}

			assert.equal(await repos.message.letGo(mailboxId, 100, LATER, 10), 1);

			const placeOf = ({
				mailboxId,
				uid,
			}: {
				mailboxId: string;
				uid: number;
			}) => `${mailboxId} ${uid}`;
			const left = places.slice(1).map(placeOf).sort();
			const warnings = [
				...(await repos.syncWarning.listByMailboxId(mailboxId)),
				...(await repos.syncWarning.listByMailboxId(other)),
			];
			assert.deepEqual(warnings.map(placeOf).sort(), left);
			const setAside =
				await repos.quarantine.listByAccountConfigId(accountConfigId);
			assert.deepEqual(setAside.map(placeOf).sort(), left);
		});
	});
};
