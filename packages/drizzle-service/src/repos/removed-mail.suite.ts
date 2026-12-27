import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type {
	CalendarSuggestionItem,
	CreateMessageInput,
	RemovedMail,
} from "@remit/data-ports";
import { CalendarSuggestionState } from "@remit/domain-enums";
import type { SqliteStores } from "../databases.js";
import { randomId } from "../id.js";
import {
	composeSqliteRepositories,
	type SqliteRepositories,
} from "../sqlite-repositories.js";
import { savedAccount } from "../test-sqlite.js";
import type { OpenTestStores } from "../test-stores.js";
import { MessageLabelRepo } from "./message-label.js";
import { messageObjectsInMemory } from "./message-objects.js";

const { Pending, Accepted, Superseded } = CalendarSuggestionState;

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

				const isRemoved = await repos.message.deleteIfPlacement(
					messageId,
					{ uid: 2 },
					mail,
				);
				await repos.message.deleteErased(
					"inbox",
					[{ messageId, uid: 2 }],
					mail,
				);

				assert.equal(isRemoved, false);
				assert.deepEqual(await leftOf(messageId), EVERYTHING);
			});
		}

		describe("a row that gives its labels to a copy", () => {
			const arrange = async () => {
				const old = await mailIn("inbox", 1, [Pending]);
				const copy = await mailIn("archive", 2, []);
				const labelsOf = (messageId: string) =>
					repos.messageLabel.listByMessageId(messageId);
				const handOver = () =>
					repos.message.deleteIfPlacement(old, { uid: 1 }, "MayReturn", {
						messageId: copy,
						expected: { status: "active", mailboxId: "archive", uid: 2 },
					});
				return { old, copy, labelsOf, handOver };
			};

			test("goes in the step that writes them, and a label the copy had stays as it is", async () => {
				const { old, copy, labelsOf, handOver } = await arrange();
				const [own] = await labelsOf(old);
				const [both] = await labelsOf(copy);
				await repos.messageLabel.apply({
					messageId: old,
					labelId: both.labelId,
					accountConfigId,
					appliedByFilterId: "of the old row",
				});
				const byFilter = await repos.messageLabel.apply({
					messageId: old,
					labelId: randomId(),
					accountConfigId,
					appliedByFilterId: "filter",
				});

				assert.equal(await handOver(), true);

				assert.deepEqual(await repos.message.get([old]), []);
				const onCopy = new Map(
					(await labelsOf(copy)).map((label) => [label.labelId, label]),
				);
				assert.equal(onCopy.size, 3);
				assert.deepEqual(onCopy.get(both.labelId), both);
				assert.equal(
					onCopy.get(own.labelId)?.messageLabelId,
					MessageLabelRepo.deriveId(copy, own.labelId),
				);
				assert.equal(onCopy.get(byFilter.labelId)?.appliedByFilterId, "filter");
				assert.equal(
					(await labelsOf(old)).length,
					3,
					"they come back with a mail that returns",
				);
			});

			const addLabel = (messageId: string) =>
				repos.messageLabel.apply({
					messageId,
					labelId: randomId(),
					accountConfigId,
				});
			const takeLabelOff = async (messageId: string) => {
				const [label] = await repos.messageLabel.listByMessageId(messageId);
				await repos.messageLabel.remove(messageId, label.labelId);
			};
			const others: Record<
				string,
				(old: string, copy: string) => Promise<unknown>
			> = {
				"the old row moved": (old) =>
					repos.message.transitionPlacement(old, {}, { uid: 9 }),
				"the copy moved": (_, copy) =>
					repos.message.transitionPlacement(copy, {}, { uid: 9 }),
				"the copy is on its way out": (_, copy) =>
					repos.message.transitionPlacement(copy, {}, { status: "deleting" }),
				"a label came": addLabel,
				"a label was taken off": takeLabelOff,
				"one label took the place of another": async (old) => {
					await takeLabelOff(old);
					await addLabel(old);
				},
				"its invitation was answered": async (old) => {
					const [{ suggestionId }] =
						await repos.calendarSuggestion.listByMessage(accountConfigId, old);
					await repos.calendarSuggestion.settle(accountConfigId, suggestionId, {
						state: Accepted,
						acceptedCalendarObjectId: "",
					});
				},
			};
			for (const [name, other] of Object.entries(others)) {
				test(`stays and gives nothing when ${name} right before the commit`, async () => {
					const { old, copy, labelsOf, handOver } = await arrange();
					const onCopy = await labelsOf(copy);
					let onOld: unknown;
					beforeCommit = async () => {
						await other(old, copy);
						onOld = await labelsOf(old);
					};

					assert.equal(await handOver(), false);

					assert.equal((await repos.message.get([old])).length, 1);
					assert.deepEqual(await labelsOf(old), onOld);
					assert.deepEqual(await labelsOf(copy), onCopy);
				});
			}
		});

		test("a folder takes the traces of the mail erased with it, not of mail that left or was still arriving", async () => {
			await savedAccount(stores.app.db, "account");
			const created = await repos.mailbox.create({
				accountId: "account",
				namespacePrefix: "",
				hierarchyDelimiter: "/",
				fullPath: "Old",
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
			const { mailboxId } = created.mailbox;
			const erased = await mailIn(mailboxId, 1);
			const left = await mailIn(mailboxId, 2);
			// Its UID is still one of the folder it is moving out of.
			const arriving = await mailIn(mailboxId, 3, undefined, {
				status: "moving",
				originalMailboxId: "inbox",
				originalUid: 3,
			});

			await repos.mailbox.deleteMailboxWithMail("account", mailboxId, [1, 3]);

			assert.deepEqual(await repos.message.get([erased, left, arriving]), []);
			const kept = { labels: 1, invitations: [Accepted] };
			assert.deepEqual(await leftOf(erased), NOTHING);
			assert.deepEqual(await leftOf(left), kept);
			assert.deepEqual(await leftOf(arriving), kept);
		});
	});
};
