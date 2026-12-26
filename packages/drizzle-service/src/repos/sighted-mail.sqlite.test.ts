import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { BodyPartUpsertInput, SightedMailWrite } from "@remit/data-ports";
import { AddressRole, ReferenceType } from "@remit/domain-enums";
import { eq } from "drizzle-orm";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import {
	envelopeTable,
	messageSearchTextTable,
} from "../schema/message-data.js";
import { createSqliteRepositories } from "../sqlite-repositories.js";
import { createShippedSqliteDb, sharedDatabases } from "../test-sqlite.js";
import { messageObjectsInMemory } from "./message-objects.js";
import { folderAt } from "./test-helpers.js";

const DATE = 1_700_000_000_000;

const part = (
	over: Partial<BodyPartUpsertInput> = {},
): BodyPartUpsertInput => ({
	partPath: "1",
	parentPartPath: null,
	mediaType: "TEXT",
	mediaSubtype: "plain",
	transferEncoding: "7BIT",
	sizeOctets: 42,
	isMultipart: false,
	parameters: [{ parameterName: "charset", parameterValue: "utf-8" }],
	...over,
});

const sighted = (
	messageId: string,
	at: { mailboxId: string; uid: number },
	claim: SightedMailWrite["claim"],
	subject: string,
	over: Partial<SightedMailWrite> = {},
): SightedMailWrite => ({
	message: {
		messageId,
		...at,
		sequenceNumber: at.uid,
		rfc822Size: 100,
		internalDate: DATE,
	},
	claim,
	envelope: { dateValue: DATE, dateRaw: "raw", subject },
	references: [
		{
			messageIdValue: `<${subject}@example.com>`,
			referenceType: ReferenceType.References,
			referenceOrder: 0,
		},
	],
	addresses: [
		{
			addressId: `address-${subject}`,
			displayName: subject,
			normalizedEmail: `${subject}@example.com`,
			addressRole: AddressRole.From,
			addressOrder: 0,
		},
	],
	bodyParts: [part()],
	...over,
});

describe("saving a sighted mail", () => {
	const { db, immediate, close } = createShippedSqliteDb();
	after(close);
	const repos = createSqliteRepositories(
		sharedDatabases({ db, immediate }),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
	const inbox = { mailboxId: "", uid: 1 };
	const archive = { mailboxId: "", uid: 9 };
	before(async () => {
		inbox.mailboxId = await folderAt(repos.mailbox, "INBOX");
		archive.mailboxId = await folderAt(repos.mailbox, "Archive");
	});

	const storedSubjects = async (messageId: string) => {
		const data = await repos.envelope.getMessageData(messageId);
		return {
			subjects: data.envelope.map((row) => row.subject),
			references: data.messageReference.map((row) => row.messageIdValue),
			from: data.envelopeAddress.map((row) => row.normalizedEmail),
		};
	};
	const allFrom = (subject: string) => ({
		subjects: [subject],
		references: [`<${subject}@example.com>`],
		from: [`${subject}@example.com`],
	});

	test("a new mail gets its row and everything stored about it", async () => {
		const row = await repos.message.saveSighted(
			sighted("new", inbox, { kind: "Create" }, "first"),
		);

		assert.equal(row?.uid, 1);
		assert.deepEqual(await storedSubjects("new"), allFrom("first"));
		const data = await repos.envelope.getMessageData("new");
		assert.equal(data.bodyPart[0].isMultipart, false);
		assert.equal(data.bodyPart[0].sizeOctets, 42);
		assert.equal(data.bodyPart[0].parentBodyPartId, undefined);
		assert.equal(data.bodyPartParameter[0].parameterValue, "utf-8");
	});

	test("its parts are read in the order of the mail", async () => {
		const paths = ["10", "2.1", "1", "2", "2.10", "2.9"];
		await repos.message.saveSighted(
			sighted("parts", inbox, { kind: "Create" }, "parts", {
				bodyParts: paths.map((partPath) => part({ partPath })),
			}),
		);

		const inOrder = ["1", "2", "2.1", "2.9", "2.10", "10"];
		for (const { bodyPart } of [
			await repos.message.describe("parts"),
			await repos.envelope.getMessageData("parts"),
		]) {
			assert.deepEqual(
				bodyPart.map(({ partPath }) => partPath),
				inOrder,
			);
		}
	});

	test("a mail whose folder is gone is not saved, and nor is its text", async () => {
		const mailboxId = await folderAt(repos.mailbox, "Removed");
		await repos.mailbox.delete("account", mailboxId);

		const row = await repos.message.saveSighted(
			sighted("late", { mailboxId, uid: 1 }, { kind: "Create" }, "late"),
		);
		await repos.message.setSearchText("late", "the whole text");

		assert.equal(row, undefined);
		for (const table of [envelopeTable, messageSearchTextTable]) {
			assert.deepEqual(
				await db.select().from(table).where(eq(table.messageId, "late")),
				[],
			);
		}
	});

	test("a mail stays where it is when the folder it moved to is gone", async () => {
		const mailboxId = await folderAt(repos.mailbox, "Emptied");
		await repos.mailbox.delete("account", mailboxId);
		await repos.message.saveSighted(
			sighted("kept", inbox, { kind: "Create" }, "kept"),
		);

		const row = await repos.message.saveSighted(
			sighted(
				"kept",
				{ mailboxId, uid: 2 },
				{ kind: "Move", from: inbox },
				"moved",
			),
		);

		assert.equal(row, undefined);
		assert.equal((await repos.message.get("kept")).mailboxId, inbox.mailboxId);
		assert.deepEqual(await storedSubjects("kept"), allFrom("kept"));
	});

	test("saving it again repeats nothing", async () => {
		const save = sighted("again", inbox, { kind: "Create" }, "again");
		await repos.message.saveSighted(save);
		const row = await repos.message.saveSighted(save);

		assert.equal(row?.messageId, "again");
		assert.deepEqual(await storedSubjects("again"), allFrom("again"));
		assert.equal((await repos.envelope.listBodyParts("again")).length, 1);
	});

	for (const claim of [
		{ kind: "Create" },
		{ kind: "Keep" },
		{ kind: "Move", from: { mailboxId: "sent", uid: 4 } },
	] as const) {
		test(`a ${claim.kind} that finds the row elsewhere writes nothing of its mail`, async () => {
			const messageId = `lost-${claim.kind}`;
			await repos.message.saveSighted(
				sighted(messageId, inbox, { kind: "Create" }, "winner"),
			);

			const row = await repos.message.saveSighted(
				sighted(messageId, archive, claim, "loser", {
					bodyParts: [part(), part({ partPath: "2" })],
				}),
			);

			assert.equal(row, undefined);
			assert.deepEqual(await storedSubjects(messageId), allFrom("winner"));
			assert.equal((await repos.envelope.listBodyParts(messageId)).length, 1);
			assert.equal(
				(await repos.message.get(messageId)).mailboxId,
				inbox.mailboxId,
			);
		});
	}

	test("a row that moves settles where the mail was sighted, listing included", async () => {
		await repos.message.saveSighted(
			sighted("mover", inbox, { kind: "Create" }, "mover"),
		);
		await repos.threadMessage.create({
			accountConfigId: "config",
			threadId: "mover",
			messageId: "mover",
			...inbox,
			referenceOrder: 0,
			internalDate: DATE,
			sentDate: DATE,
			isRead: false,
			isDeleted: false,
			hasAttachment: false,
			hasStars: false,
		});

		const row = await repos.message.saveSighted(
			sighted("mover", archive, { kind: "Move", from: inbox }, "mover"),
		);

		assert.equal(row?.mailboxId, archive.mailboxId);
		const listing = await repos.threadMessage.findByMessageId(
			"config",
			"mover",
		);
		assert.equal(listing?.mailboxId, archive.mailboxId);
		assert.equal(listing?.uid, 9);
	});

	test("two body parts with one path become one row", async () => {
		await repos.message.saveSighted(
			sighted("twice", inbox, { kind: "Create" }, "twice", {
				bodyParts: [part({ sizeOctets: 10 }), part({ sizeOctets: 20 })],
			}),
		);

		const parts = await repos.envelope.listBodyParts("twice");
		assert.deepEqual(
			parts.map((row) => row.sizeOctets),
			[20],
		);
	});

	test("the UIDs of a folder change, in and on their way out of it, and nothing else does", async () => {
		const place = (
			messageId: string,
			placement: { mailboxId: string; uid: number } & Partial<
				SightedMailWrite["message"]
			>,
		) =>
			repos.message.create({
				messageId,
				sequenceNumber: 1,
				rfc822Size: 100,
				internalDate: DATE,
				status: "active",
				syncStatus: "synced",
				...placement,
			});
		await place("stays", { mailboxId: "folder", uid: 1 });
		await place("deleting", {
			mailboxId: "folder",
			uid: 2,
			status: "deleting",
		});
		await place("leaving", {
			mailboxId: "trash",
			uid: 3,
			status: "moving",
			originalMailboxId: "folder",
			originalUid: 3,
		});
		await place("coming", {
			mailboxId: "folder",
			uid: 4,
			status: "moving",
			originalMailboxId: "sent",
			originalUid: 4,
		});
		await place("changed", { mailboxId: "folder", uid: 5 });
		await place("deleted", {
			mailboxId: "folder",
			uid: 6,
			status: "deleted",
		});

		await place("bare", { mailboxId: "folder", uid: 0 });
		await place("bare too", { mailboxId: "folder", uid: 0 });
		await place("bare last", { mailboxId: "folder", uid: 0 });
		await place("copy", { mailboxId: "folder", uid: 0, status: "moving" });

		for (const limit of [1, 2, 100]) {
			const listed: string[] = [];
			let continuationToken: string | undefined;
			do {
				const page = await repos.message.listRowsToRebuild("folder", {
					limit,
					continuationToken,
				});
				assert.ok(page.items.length <= limit);
				listed.push(...page.items.map(({ messageId }) => messageId));
				continuationToken = page.continuationToken;
			} while (continuationToken);
			assert.deepEqual(listed, [
				"bare",
				"bare too",
				"bare last",
				"stays",
				"deleting",
				"leaving",
				"changed",
			]);
		}

		await repos.message.renumberUids("folder", [
			{ messageId: "stays", uid: 1, newUid: 11 },
			{ messageId: "deleting", uid: 2, newUid: 12 },
			{ messageId: "leaving", uid: 3, newUid: 0 },
			{ messageId: "coming", uid: 4, newUid: 14 },
			{ messageId: "changed", uid: 50, newUid: 15 },
		]);

		const after = await repos.message.get([
			"stays",
			"deleting",
			"leaving",
			"coming",
			"changed",
		]);
		assert.deepEqual(
			Object.fromEntries(
				after.map(({ messageId, mailboxId, uid, originalUid, status }) => [
					messageId,
					[mailboxId, uid, originalUid, status],
				]),
			),
			{
				stays: ["folder", 11, undefined, "active"],
				deleting: ["folder", 12, undefined, "deleting"],
				leaving: ["trash", 0, 0, "moving"],
				coming: ["folder", 4, 4, "moving"],
				changed: ["folder", 5, undefined, "active"],
			},
		);
	});

	test("every row without a UID is read, however many there are", async () => {
		const bare = Array.from({ length: 5002 }, (_, i) => ({
			messageId: `bare-${i}`,
			mailboxId: "crowded",
			uid: i === 0 ? 7 : 0,
			sequenceNumber: 1,
			rfc822Size: 100,
			internalDate: DATE,
			status: "active" as const,
			syncStatus: "synced" as const,
		}));
		for (const input of bare) await repos.message.create(input);
		await repos.message.create({
			...bare[1],
			messageId: "elsewhere",
			mailboxId: "other",
		});

		const rows = await repos.message.listActivePlacements(
			"crowded",
			[0, 7],
			"Settled",
		);

		assert.deepEqual(
			new Set(rows.map(({ messageId }) => messageId)),
			new Set(bare.map(({ messageId }) => messageId)),
		);
		assert.equal(rows.length, bare.length);
	});
});
