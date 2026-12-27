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
