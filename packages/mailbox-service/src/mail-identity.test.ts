import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { IdentityCandidate } from "@remit/data-ports";
import { deriveMessageId } from "@remit/data-ports/id";
import {
	couldBeSameMail,
	newRowIds,
	resolveSighting,
	type SightedMail,
} from "./mail-identity.js";

const SENT = 1_700_000_000_000;

const mail = (overrides: Partial<SightedMail> = {}): SightedMail => ({
	uid: 9,
	messageIdHeader: "<a@example.com>",
	sentDate: SENT,
	fromEmail: "sender@example.com",
	subject: "Hello",
	rfc822Size: 100,
	...overrides,
});

const row = (
	overrides: Partial<IdentityCandidate> = {},
): IdentityCandidate => ({
	messageId: "row",
	mailboxId: "inbox",
	uid: 5,
	status: "active",
	internalDate: SENT,
	messageIdHeader: "<a@example.com>",
	sentDate: SENT,
	fromEmail: "sender@example.com",
	subject: "Hello",
	rfc822Size: 100,
	updatedAt: SENT,
	folderIsGone: false,
	...overrides,
});

const ARCHIVE = {
	mailboxId: "archive",
	holdsEverything: false,
	foldersAreLabels: false,
};

const resolve = (
	sighted: SightedMail,
	rows: IdentityCandidate[],
	said: { departed?: string[]; held?: string[] } = {},
	folder = ARCHIVE,
) =>
	resolveSighting(sighted, rows, folder, {
		departed: new Set(said.departed),
		held: new Set(said.held),
	});

describe("which mails could be the same", () => {
	it("needs the same Message-ID and Date", () => {
		assert.equal(couldBeSameMail(mail({ subject: "Rewritten" }), row()), true);
		assert.equal(couldBeSameMail(mail({ sentDate: SENT + 1 }), row()), false);
		assert.equal(
			couldBeSameMail(mail({ messageIdHeader: "<b@example.com>" }), row()),
			false,
		);
		assert.equal(couldBeSameMail(mail({ messageIdHeader: "" }), row()), false);
	});

	it("needs the same Date, From and Subject when neither has a Message-ID", () => {
		const bare = row({ messageIdHeader: undefined });
		assert.equal(couldBeSameMail(mail({ messageIdHeader: "<>" }), bare), true);
		assert.equal(
			couldBeSameMail(mail({ messageIdHeader: "", subject: "Other" }), bare),
			false,
		);
	});
});

describe("what a sighting of a mail is", () => {
	it("is new when no row could be it", () => {
		assert.equal(
			resolve(mail(), [row({ messageIdHeader: "<b@example.com>" })]).kind,
			"NewMail",
		);
	});

	it("is a move, without a look at the body, when everything is equal", () => {
		const verdict = resolve(mail(), [row()], { departed: ["row"] });
		assert.deepEqual(verdict, { kind: "Moved", row: row() });
	});

	for (const [what, sighted, stored] of [
		["the size differs", mail({ rfc822Size: 101 }), row()],
		["the subject differs", mail({ subject: "Rewritten" }), row()],
		[
			"there is no Message-ID",
			mail({ messageIdHeader: "" }),
			row({ messageIdHeader: undefined }),
		],
	] as const) {
		it(`is in doubt when the old folder let go of it and ${what}`, () => {
			assert.equal(
				resolve(sighted, [stored], { departed: ["row"] }).kind,
				"InDoubt",
			);
		});
	}

	it("is a second copy when the old folder still holds it, this folder included", () => {
		assert.equal(resolve(mail(), [row()], { held: ["row"] }).kind, "NewMail");
		assert.equal(
			resolve(mail(), [row({ mailboxId: "archive" })], { held: ["row"] }).kind,
			"NewMail",
		);
	});

	it("is the same mail under another label when folders are labels and the size is equal", () => {
		const labels = { ...ARCHIVE, foldersAreLabels: true };
		const held = { held: ["row"] };
		assert.equal(resolve(mail(), [row()], held, labels).kind, "ThisRow");
		assert.equal(
			resolve(mail({ rfc822Size: 101 }), [row()], held, labels).kind,
			"NewMail",
		);
		assert.equal(
			resolve(mail(), [row({ mailboxId: "archive" })], held, labels).kind,
			"NewMail",
		);
	});

	it("is in doubt when two rows left without a trace and both look like it", () => {
		const twin = row({ messageId: "twin" });
		const verdict = resolve(mail(), [row(), twin], {
			departed: ["row", "twin"],
		});
		assert.deepEqual(verdict, { kind: "InDoubt", rows: [row(), twin] });
	});

	it("is listed where it is filed when the folder shows a copy of everything", () => {
		const allMail = { ...ARCHIVE, holdsEverything: true };
		assert.equal(resolve(mail(), [row()], {}, allMail).kind, "ThisRow");
		assert.equal(
			resolve(mail({ rfc822Size: 101 }), [row()], {}, allMail).kind,
			"NewMail",
		);
	});

	it("is a move into the copy of everything when its folder was renamed or removed", () => {
		const allMail = { ...ARCHIVE, holdsEverything: true };
		const stray = row({ messageId: "stray", folderIsGone: true });
		const said = { departed: ["stray"] };
		assert.deepEqual(resolve(mail(), [stray], said, allMail), {
			kind: "Moved",
			row: stray,
		});
		assert.deepEqual(resolve(mail(), [stray, row()], said, allMail), {
			kind: "ThisRow",
			row: row(),
		});
	});

	it("never waits in the copy of everything for a row in another folder", () => {
		const allMail = { ...ARCHIVE, holdsEverything: true };
		const stray = row({ messageId: "stray", folderIsGone: true });
		assert.deepEqual(
			resolve(
				mail({ rfc822Size: 101 }),
				[stray, row()],
				{ departed: ["stray"] },
				allMail,
			),
			{ kind: "InDoubt", rows: [stray] },
		);
	});

	it("waits when the old folder could not be asked", () => {
		assert.equal(resolve(mail(), [row()]).kind, "NotYet");
	});

	it("waits for a mail our own move is bringing here", () => {
		const moving = row({
			status: "moving",
			mailboxId: "archive",
			originalMailboxId: "inbox",
			originalUid: 5,
		});
		assert.equal(resolve(mail(), [moving]).kind, "NotYet");
		assert.equal(resolve(mail({ rfc822Size: 101 }), [moving]).kind, "NotYet");
	});

	it("waits for a mail in flight to another folder", () => {
		assert.equal(
			resolve(mail(), [row({ status: "moving", mailboxId: "trash" })]).kind,
			"NotYet",
		);
	});

	it("is still the row that is moving out of this folder, at its old UID", () => {
		const leaving = row({
			status: "moving",
			mailboxId: "trash",
			uid: 9,
			originalMailboxId: "archive",
			originalUid: 9,
		});
		assert.equal(resolve(mail({ uid: 9 }), [leaving]).kind, "ThisRow");
	});

	it("never is a row that was given up on", () => {
		assert.equal(resolve(mail(), [row({ status: "deleted" })]).kind, "NewMail");
	});
});

describe("the ids of new rows", () => {
	const FOLDER = { mailboxId: "archive", uidValidity: 7 };
	const canonical = deriveMessageId("account", "<a@example.com>");

	it("gives the Message-ID's own id to one mail, and another id to the next", () => {
		const ids = newRowIds("account", FOLDER, [mail(), mail({ uid: 8 })], []);

		assert.equal(ids.get(9), canonical);
		assert.notEqual(ids.get(8), canonical);
	});

	it("never hands out an id a row holds, and gives the same answer again", () => {
		const first = newRowIds("account", FOLDER, [mail()], [canonical]).get(9);
		const again = newRowIds("account", FOLDER, [mail()], [canonical]).get(9);
		const copy = newRowIds(
			"account",
			FOLDER,
			[mail()],
			[canonical, first ?? ""],
		).get(9);

		assert.equal(first, again);
		assert.equal(new Set([canonical, first, copy]).size, 3);
	});

	it("tells mails without a Message-ID apart by folder, UIDVALIDITY and UID", () => {
		const bare = [mail({ messageIdHeader: "" })];
		const ids = [
			newRowIds("account", FOLDER, bare, []),
			newRowIds("account", { ...FOLDER, uidValidity: 8 }, bare, []),
			newRowIds("account", { ...FOLDER, mailboxId: "inbox" }, bare, []),
		].map((given) => given.get(9));

		assert.equal(new Set(ids).size, 3);
	});
});
