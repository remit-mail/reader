import assert from "node:assert/strict";
import { after, test } from "node:test";
import { AddressRole, ReferenceType } from "@remit/domain-enums";
import { composeSqliteRepositories } from "../sqlite-repositories.js";
import { openD1TestStore } from "../test-d1.js";
import { savedAccount } from "../test-sqlite.js";
import { messageObjectsInMemory } from "./message-objects.js";
import { folderAt } from "./test-helpers.js";

const { store, close } = await openD1TestStore("app", "mail");
after(close);
await savedAccount(store.db, "account");
const {
	message: messages,
	envelope: envelopes,
	mailbox: mailboxes,
} = composeSqliteRepositories(
	{ app: store, mail: store, search: store },
	messageObjectsInMemory(),
);
const thirty = Array.from({ length: 30 }, (_, index) => index);

test("a mail with thirty of everything saves within D1's 100 bound parameters", async () => {
	const mailboxId = await folderAt(mailboxes, "INBOX");
	const saved = await messages.saveSighted({
		message: {
			messageId: "thirty",
			mailboxId,
			uid: 1,
			sequenceNumber: 1,
			rfc822Size: 100,
			internalDate: 1_700_000_000_000,
		},
		claim: { kind: "Create" },
		envelope: { dateValue: 1_700_000_000_000, dateRaw: "", subject: "Thirty" },
		references: thirty.map((index) => ({
			messageIdValue: `<ref-${index}@example.com>`,
			referenceType: ReferenceType.References,
			referenceOrder: index,
		})),
		addresses: thirty.map((index) => ({
			addressId: `address-${index}`,
			normalizedEmail: `to-${index}@example.com`,
			addressRole: AddressRole.To,
			addressOrder: index,
		})),
		bodyParts: thirty.map((index) => ({
			partPath: `${index + 1}`,
			parentPartPath: null,
			mediaType: "TEXT",
			mediaSubtype: "plain",
			transferEncoding: "7BIT",
			sizeOctets: 128,
			isMultipart: false,
			parameters: [{ parameterName: "charset", parameterValue: "utf-8" }],
		})),
	});

	assert.equal(saved?.messageId, "thirty");
	const data = await envelopes.getMessageData("thirty");
	assert.equal(data.messageReference.length, 30);
	assert.equal(data.envelopeAddress.length, 30);
	assert.equal(data.bodyPart.length, 30);
	assert.equal(data.bodyPartParameter.length, 30);

	await messages.renumberUids(mailboxId, [
		{ messageId: "thirty", uid: 1, newUid: 7 },
	]);
	assert.equal((await messages.get("thirty")).uid, 7);
});
