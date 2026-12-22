import assert from "node:assert";
import { describe, it } from "node:test";
import type { ThreadMessageItem } from "@remit/data-ports";
import type { MailFinder } from "@remit/mailbox-service";
import {
	eml,
	FakeImapServer,
} from "@remit/mailbox-service/test-helpers/fake-imap";
import {
	buildThreadMessageMoveUpdate,
	probePausedPlacement,
} from "./message-move.js";

const sourceMailboxId = "source-mailbox-id-aaaaaaaaa";
const destinationMailboxId = "destination-mailbox-aaaaa";

const baseThreadMessage = {
	sentDate: 1700000000000,
	mailboxId: sourceMailboxId,
	isRead: true,
	isDeleted: false,
	hasStars: true,
	hasAttachment: false,
} satisfies Pick<
	ThreadMessageItem,
	| "sentDate"
	| "mailboxId"
	| "isRead"
	| "isDeleted"
	| "hasStars"
	| "hasAttachment"
>;

describe("buildThreadMessageMoveUpdate", () => {
	// Regression for the same composites-direction landmine PR #186 fixed in
	// `flag-queue.ts`. The CURRENT row state must go in `composites`; the NEW
	// values must go in `set`. Flipping any of these silently drops the
	// ThreadMessage local update on every IMAP MOVE — the row stays in the
	// source mailbox while the IMAP server thinks it moved.

	it("set carries the NEW uid, mailboxId, and isDeleted=false", () => {
		const args = buildThreadMessageMoveUpdate(
			baseThreadMessage,
			42,
			destinationMailboxId,
		);

		assert.strictEqual(args.set.uid, 42, "set.uid must be the NEW uid");
		assert.strictEqual(
			args.set.mailboxId,
			destinationMailboxId,
			"set.mailboxId must be the NEW destination mailbox",
		);
		assert.strictEqual(
			args.set.isDeleted,
			false,
			"set.isDeleted must be false (move is not a delete)",
		);
	});

	it("composites mirrors every CURRENT indexed attribute on the threadMessage", () => {
		const tm = {
			sentDate: 1700000000123,
			mailboxId: sourceMailboxId,
			isRead: false,
			isDeleted: true,
			hasStars: true,
			hasAttachment: true,
		};

		const args = buildThreadMessageMoveUpdate(tm, 99, destinationMailboxId);

		assert.deepStrictEqual(args.composites, {
			sentDate: tm.sentDate,
			mailboxId: tm.mailboxId,
			isRead: tm.isRead,
			isDeleted: tm.isDeleted,
			hasStars: tm.hasStars,
			hasAttachment: tm.hasAttachment,
		});
	});
});

const _accountId = "alice-account-aaaaaaaaaa";

describe("probePausedPlacement — which folder a paused mutation left the message in (#1203)", () => {
	const HEADER = "<paused@example.com>";

	const serverHolding = (holdings: Record<string, number[]>) => {
		const server = new FakeImapServer();
		server.addFolder("INBOX");
		server.addFolder("Archive");
		for (const [path, uids] of Object.entries(holdings)) {
			for (const uid of uids)
				server.deliver(path, eml({ "Message-ID": HEADER }), { uid: uid });
		}
		return server;
	};

	const opened = (server: FakeImapServer): string[] =>
		server.log
			.filter((line) => /^(SELECT|EXAMINE) /.test(line))
			.map((line) => line.split(" ")[1] ?? "");

	const findMail: MailFinder = async (connection, path) => {
		await connection.openBox(path, true);
		const uids = await connection.search([["HEADER", "Message-ID", HEADER]]);
		return uids.length === 0
			? { kind: "Absent" }
			: { kind: "Found", uid: Math.max(...uids) };
	};

	const probe = (
		server: FakeImapServer,
		input: Partial<Parameters<typeof probePausedPlacement>[1]> = {},
	) =>
		probePausedPlacement(server.connection(), {
			findMail,
			sourceMailboxPath: "INBOX",
			destinationMailboxPath: "Archive",
			...input,
		});

	it("stops at the source and never asks the destination when the source still holds it", async () => {
		const server = serverHolding({ INBOX: [4], Archive: [12] });

		assert.deepStrictEqual(await probe(server), { kind: "at-source" });
		assert.deepStrictEqual(
			opened(server),
			["INBOX"],
			"a source hit ends it: with the mutation unrun, every destination hit is an older copy (#1122)",
		);
	});

	it("answers the destination's highest matching uid once the source has let go", async () => {
		const server = serverHolding({ Archive: [12, 77] });

		assert.deepStrictEqual(await probe(server), {
			kind: "at-destination",
			uid: 77,
		});
	});

	it("answers gone when neither folder holds it", async () => {
		assert.deepStrictEqual(await probe(serverHolding({})), { kind: "gone" });
	});

	it("answers gone, not at-source, when there is no destination to ask", async () => {
		const server = serverHolding({});

		assert.deepStrictEqual(
			await probe(server, { destinationMailboxPath: undefined }),
			{ kind: "gone" },
		);
		assert.deepStrictEqual(opened(server), ["INBOX"]);
	});

	// A row nothing can be searched by cannot be asked about, and the server's
	// silence is not an answer. `unprobeable` keeps that distinct from `gone`.
	it("says so when the row carries nothing to search by", async () => {
		const server = serverHolding({ INBOX: [4] });

		assert.deepStrictEqual(
			await probe(server, {
				findMail: async () => ({ kind: "Unsearchable" }),
			}),
			{
				kind: "unprobeable",
			},
		);
		assert.deepStrictEqual(server.log, []);
	});
});
