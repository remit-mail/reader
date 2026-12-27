/**
 * Mail that another program took from its folder, and that a later sync looks for: a
 * move, a delete or a filing whose search got no answer (#2104), and a move or delete
 * that the server refused before that (#2121).
 */
import assert from "node:assert/strict";
import { after, before, describe, it, type TestContext } from "node:test";
import type { MailboxItem, MessageItem } from "@remit/data-ports";
import { abandonedMutationOf } from "@remit/data-ports/message-settlement";
import {
	MailboxSpecialUse,
	MessageCategory,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	ExpungeRefusedError,
	REFUSED_SYNC_STATUS,
} from "@remit/mailbox-service";
import { imapError } from "@remit/mailbox-service/test-helpers/fake-imap";
import type { ProcessContext } from "../context.js";
import type {
	EmptyTrashEvent,
	MessageDeleteEvent,
	MessageMoveEvent,
	PlacementMovePushEvent,
	SyncMessagesEvent,
} from "../events.js";
import { askFor, KINDS, type Kind } from "../test-helpers/changes-of-place.js";
import {
	mail,
	openStore,
	type SeededMessage,
	type World,
} from "../test-helpers/test-world.js";
import { handleEmptyTrash } from "./empty-trash.js";
import { handleMessageDelete } from "./message-delete.js";
import { handleMessageMove } from "./message-move.js";
import { handlePlacementMovePush } from "./placement-move-push.js";
import { syncMessages } from "./sync-messages.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

type Job =
	| EmptyTrashEvent
	| MessageDeleteEvent
	| MessageMoveEvent
	| PlacementMovePushEvent
	| SyncMessagesEvent;

const LABEL = "label";

const ATTEMPTS = [1, 2, 3];

const run = async (
	job: Job,
	ctx: ProcessContext,
	receiveCount: number,
): Promise<void> => {
	switch (job.type) {
		case "EMPTY_TRASH":
			return handleEmptyTrash(job, ctx);
		case "MESSAGE_DELETE":
			return handleMessageDelete(job, ctx, receiveCount);
		case "MESSAGE_MOVE":
			return handleMessageMove(job, ctx, receiveCount);
		case "PLACEMENT_MOVE_PUSH":
			return handlePlacementMovePush(job, ctx, receiveCount);
		case "SYNC_MESSAGES":
			return syncMessages(job, ctx);
	}
};

const arrange = async () => {
	const w = await store.world();
	const folders = {
		INBOX: await w.folder("INBOX"),
		Projects: await w.folder("Projects"),
		Archive: await w.folder("Archive"),
		Trash: await w.folder("Trash", { specialUse: MailboxSpecialUse.Trash }),
		Travel: await w.folder("Travel"),
	};
	let at = 0;
	/** The jobs that were sent since the last call. */
	const sent = (): Job[] => {
		const jobs = w.queued().slice(at) as never as Job[];
		at = w.queued().length;
		return jobs;
	};
	/** Runs these jobs and all that they send, and says how many were a search. */
	const finish = async (jobs = sent(), ctx = w.ctx()): Promise<number> => {
		let searches = 0;
		let ran = 0;
		for (let next = jobs; next.length > 0; next = sent()) {
			for (const job of next) {
				ran += 1;
				assert.ok(ran < 100, "the jobs keep sending each other");
				if (job.type === "PLACEMENT_MOVE_PUSH") searches += 1;
				for (const attempt of ATTEMPTS) {
					const isDone = await run(job, ctx, attempt).then(
						() => true,
						() => false,
					);
					if (isDone) break;
				}
			}
		}
		return searches;
	};
	return { w, folders, sent, finish };
};

type Arranged = Awaited<ReturnType<typeof arrange>>;

/** The mail server gives no answer. */
const away = (w: World): ProcessContext =>
	w.ctx({
		pool: w.connectVia(() => ({
			getConnection: async () => {
				throw new Error("Connection reset");
			},
			disconnect: async () => {},
		})),
	});

/** One folder gives no access, so the next search ends in doubt. */
const denyArchive = ({ imap }: World): void => {
	imap.justBefore.set("EXAMINE Archive", () => {
		imap.failNext.EXAMINE = imapError("NOPERM", "Not allowed");
	});
};

const target = (kind: Kind, { Trash, Travel }: Arranged["folders"]) =>
	kind === "move to Trash" ? Trash : Travel;

/** A mail in Projects, and the job of what was asked for it. */
const askedFor = async (kind: Kind) => {
	const a = await arrange();
	const message = await a.w.message(a.folders.Projects);
	a.sent();
	await askFor(
		kind,
		a.w,
		message.messageId,
		a.folders.Projects,
		target(kind, a.folders),
	);
	const [job] = a.sent();
	assert.ok(job);
	return { ...a, message, job };
};

const labelled = async (
	w: World,
	folder: MailboxItem,
): Promise<SeededMessage> => {
	const message = await w.message(folder);
	await w.client.messageLabel.apply({
		accountConfigId: w.account.accountConfigId,
		messageId: message.messageId,
		labelId: LABEL,
	});
	return message;
};

const labels = async (w: World, messageId: string): Promise<number> =>
	(await w.client.messageLabel.listByMessageId(messageId)).length;

const NAMED = {
	"move to Trash": MessageMutation.delete,
	"permanent delete": MessageMutation.delete,
	move: MessageMutation.move,
	filing: MessageMutation.none,
};

/** In its old folder, and shown as "Not moved" or "Not deleted" unless a filter filed it. */
const assertShown = async (
	w: World,
	{ messageId }: SeededMessage,
	kind: Kind,
	syncStatus: string,
): Promise<void> => {
	const row = await w.row(messageId);
	assert.ok(row);
	assert.equal(row.status, MessageStatus.active);
	assert.equal(row.syncStatus, syncStatus);
	assert.equal(abandonedMutationOf(row), NAMED[kind]);
};

for (const kind of KINDS) {
	describe(`a ${kind} of a mail that another program took`, () => {
		it("is cleared by a later sync when its search got no answer", async () => {
			const { w, folders, finish, message, job } = await askedFor(kind);
			w.imap.expunge("Projects", message.uid);
			await run(job, w.ctx(), 1);

			await finish(undefined, away(w));
			await assertShown(w, message, kind, MessageSyncStatus.failed);

			await w.sync(folders.Projects.mailboxId);
			assert.equal(await finish(), 1);
			assert.equal(await w.row(message.messageId), undefined);
		});

		it("isn't searched for again by a sync when its search ended in doubt", async () => {
			const { w, folders, finish, message, job } = await askedFor(kind);
			w.imap.expunge("Projects", message.uid);
			denyArchive(w);
			await finish([job]);
			await assertShown(w, message, kind, MessageSyncStatus.abandoned);

			await w.sync(folders.Projects.mailboxId);
			assert.equal(await finish(), 0);
			await assertShown(w, message, kind, MessageSyncStatus.abandoned);
		});
	});
}

for (const kind of KINDS.filter((other) => other !== "permanent delete")) {
	describe(`a ${kind} that is tried again when its folder is gone`, () => {
		const removeTarget = async ({ w, folders }: Arranged): Promise<void> => {
			const { fullPath, mailboxId } = target(kind, folders);
			w.imap.removeFolder(fullPath);
			await w.client.mailbox.delete(w.account.accountId, mailboxId);
		};

		for (const hasUid of [true, false]) {
			it(`clears a mail that had moved, ${hasUid ? "by its UID" : "also when its row has no UID"}`, async () => {
				const { message, job, ...a } = await askedFor(kind);
				a.w.imap.expunge("Projects", message.uid);
				if (!hasUid) {
					await a.w.client.message.transitionPlacement(
						message.messageId,
						{},
						{ uid: 0 },
					);
				}
				await removeTarget(a);

				await run(job, a.w.ctx(), 2);
				assert.ok(await a.w.row(message.messageId));

				assert.equal(await a.finish(), 1);
				assert.equal(await a.w.row(message.messageId), undefined);
			});
		}

		it("keeps a mail that never left, and asks no other folder", async () => {
			const { message, job, ...a } = await askedFor(kind);
			await removeTarget(a);

			await run(job, a.w.ctx(), 2);
			await a.finish();

			const row = await a.w.row(message.messageId);
			assert.equal(row?.mailboxId, a.folders.Projects.mailboxId);
			assert.equal(row?.uid, message.uid);
			assert.equal(row?.status, MessageStatus.active);
			assert.equal(
				abandonedMutationOf(row),
				kind === "move to Trash"
					? MessageMutation.delete
					: MessageMutation.none,
			);
			assert.deepEqual(a.w.imap.commands("LIST"), []);
		});
	});
}

describe("a permanent delete that had its last try", () => {
	it("sends no search, and a later sync clears the mail once it is gone", async () => {
		const { w, folders, finish, message, job } =
			await askedFor("permanent delete");
		for (const attempt of ATTEMPTS) {
			await run(job, away(w), attempt).catch(() => {});
		}
		await assertShown(w, message, "permanent delete", MessageSyncStatus.failed);
		assert.equal(await finish(), 0);

		w.imap.expunge("Projects", message.uid);
		await w.sync(folders.Projects.mailboxId);
		await finish();
		assert.equal(await w.row(message.messageId), undefined);
	});

	it("has its answer when the server refused to erase the mail", async () => {
		const { w, message, job } = await askedFor("permanent delete");
		for (const attempt of ATTEMPTS) {
			w.imap.failNext.EXPUNGE = new ExpungeRefusedError("Projects");
			await run(job, w.ctx(), attempt).catch(() => {});
		}
		await assertShown(w, message, "permanent delete", REFUSED_SYNC_STATUS);
	});
});

/** A copy in Archive, which is another mail under the same Message-ID when it was `changed`. */
const copyInArchive = async (
	{ w, folders }: Arranged,
	{ messageIdHeader }: SeededMessage,
	copy: "same" | "changed",
): Promise<string> => {
	const uid = w.imap.deliver(
		"Archive",
		mail(messageIdHeader, copy === "same" ? undefined : "[LIST] test"),
	);
	const { mailboxId } = folders.Archive;
	await w.sync(mailboxId);
	const row = (await w.client.message.listAllByMailbox(mailboxId)).find(
		(other) => other.uid === uid,
	);
	assert.ok(row);
	return row.messageId;
};

describe("labelled mails with copies that were deleted together", () => {
	for (const kind of ["move to Trash", "permanent delete"] as const) {
		it(`are all cleared by later syncs when no search got an answer (${kind})`, async () => {
			const a = await arrange();
			const { w, folders, finish, sent } = a;
			const mails = [];
			for (const copy of ["same", "changed", "same", "same"] as const) {
				const message = await labelled(w, folders.Projects);
				const copyId = await copyInArchive(a, message, copy);
				mails.push({ message, copy, copyId });
			}
			sent();
			for (const { message } of mails) {
				const { Projects, Trash } = folders;
				await askFor(kind, w, message.messageId, Projects, Trash);
			}
			w.imap.empty("Projects");
			for (const job of sent()) await run(job, w.ctx(), 1);
			await finish(undefined, away(w));
			for (const { message } of mails) {
				await assertShown(w, message, kind, MessageSyncStatus.failed);
			}

			await w.sync(folders.Projects.mailboxId);
			await finish();

			for (const { message, copy, copyId } of mails) {
				if (copy === "same") {
					assert.equal(await w.row(message.messageId), undefined);
					assert.equal(await labels(w, copyId), 1);
				} else {
					await assertShown(w, message, kind, MessageSyncStatus.abandoned);
					assert.equal(await labels(w, message.messageId), 1);
					assert.equal(await labels(w, copyId), 0);
				}
			}
		});
	}
});

describe("a mail without a Date, which gets a second look", () => {
	for (const isMoved of [false, true]) {
		it(`is not searched for again before that look, which asks for the round of the others${isMoved ? ", also when the mail has moved by then" : ""}`, async () => {
			const a = await arrange();
			const { w, folders, finish, sent } = a;
			const { Projects, Trash } = folders;
			const raw = mail("<undated@example.com>").toString();
			w.imap.deliver(
				"Projects",
				Buffer.from(raw.replace(/^Date: .*\r\n/m, "")),
			);
			await w.sync(Projects.mailboxId);
			const [undated] = await w.client.message.listAllByMailbox(
				Projects.mailboxId,
			);
			assert.ok(undated);
			const deleted = await labelled(w, Projects);
			const copyId = await copyInArchive(a, deleted, "same");
			sent();
			await askFor("move to Trash", w, deleted.messageId, Projects, Trash);
			w.imap.empty("Projects");
			for (const job of sent()) await run(job, w.ctx(), 1);
			await finish(undefined, away(w));

			await w.sync(Projects.mailboxId);
			const [secondSync] = sent();
			assert.ok(secondSync);
			await run(secondSync, w.ctx(), 1);
			const [search] = sent();
			assert.equal(search?.type, "PLACEMENT_MOVE_PUSH");
			await run(search, w.ctx(), 1);
			const after = sent();
			assert.deepEqual(
				after.map(({ type }) => type),
				["PLACEMENT_MOVE_PUSH"],
			);
			assert.ok(await w.row(undated.messageId));

			if (isMoved) {
				await w.client.message.transitionPlacement(
					undated.messageId,
					{},
					{ mailboxId: folders.Travel.mailboxId },
				);
			}
			await finish(after);
			assert.equal((await w.row(undated.messageId)) !== undefined, isMoved);
			assert.equal(await w.row(deleted.messageId), undefined);
			assert.equal(await labels(w, copyId), 1);
		});
	}
});

describe("a labelled mail whose copy is on its way out", () => {
	it("is left without an answer, and doesn't have its folder searched again and again for the others", async () => {
		const a = await arrange();
		const { w, folders, finish, sent } = a;
		const mails = [
			await labelled(w, folders.Projects),
			await labelled(w, folders.Projects),
		];
		const copies: string[] = [];
		for (const message of mails) {
			copies.push(await copyInArchive(a, message, "same"));
		}
		sent();
		for (const { messageId } of mails) {
			const { Projects, Trash } = folders;
			await askFor("move to Trash", w, messageId, Projects, Trash);
		}
		w.imap.empty("Projects");
		for (const job of sent()) await run(job, w.ctx(), 1);
		await finish(undefined, away(w));
		const mark = (status: MessageItem["status"]) =>
			w.client.message.transitionPlacement(copies[0], {}, { status });

		await mark(MessageStatus.deleting);
		await w.sync(folders.Projects.mailboxId);
		assert.equal(await finish(), 1);
		await assertShown(w, mails[0], "move to Trash", MessageSyncStatus.failed);

		await mark(MessageStatus.active);
		await w.sync(folders.Projects.mailboxId);
		await finish();
		for (const [at, { messageId }] of mails.entries()) {
			assert.equal(await w.row(messageId), undefined);
			assert.equal(await labels(w, copies[at]), 1);
		}
	});
});

describe("a mail that Trash no longer has when Empty Trash is pressed", () => {
	const press = async ({ w, sent }: Arranged): Promise<Job[]> => {
		const { accountConfigId, accountId } = w.account;
		await w.client.messageMove.emptyTrash(accountConfigId, accountId);
		return sent();
	};

	/** What came before the press that has to clear the mail. */
	const before: Record<
		string,
		(a: Arranged, message: SeededMessage, t: TestContext) => Promise<void>
	> = {
		"another program erased it": async ({ w }, { uid }) =>
			w.imap.expunge("Trash", uid),
		"an earlier press was cut off": async (a, _, t) => {
			const jobs = await press(a);
			const stop = t.mock.method(a.w.client.message, "deleteErased", () => {
				throw new Error("the process stopped");
			});
			for (const job of jobs) {
				await assert.rejects(run(job, a.w.ctx(), 1), /the process stopped/);
			}
			stop.mock.restore();
			for (const job of jobs) await run(job, a.w.ctx(), 2);
			a.sent();
		},
		"the search after an earlier press ended in doubt": async (a, { uid }) => {
			const jobs = await press(a);
			a.w.imap.expunge("Trash", uid);
			denyArchive(a.w);
			await a.finish(jobs);
		},
	};

	for (const [name, happen] of Object.entries(before)) {
		it(`goes when ${name}`, async (t) => {
			const a = await arrange();
			const message = await a.w.message(a.folders.Trash);
			a.sent();
			await happen(a, message, t);
			assert.ok(await a.w.row(message.messageId));

			await a.finish(await press(a));

			assert.equal(await a.w.row(message.messageId), undefined);
		});

		it(`gives its labels to a copy that is the same mail when ${name}`, async (t) => {
			const a = await arrange();
			const message = await labelled(a.w, a.folders.Trash);
			const copyId = await copyInArchive(a, message, "same");
			a.sent();
			await happen(a, message, t);

			await a.finish(await press(a));

			assert.equal(await a.w.row(message.messageId), undefined);
			assert.equal(await labels(a.w, copyId), 1);
		});

		it(`stays with its labels when ${name} and the copy is another mail`, async (t) => {
			const a = await arrange();
			const message = await labelled(a.w, a.folders.Trash);
			const copyId = await copyInArchive(a, message, "changed");
			a.sent();
			await happen(a, message, t);

			await a.finish(await press(a));

			await assertShown(
				a.w,
				message,
				"move to Trash",
				MessageSyncStatus.abandoned,
			);
			assert.equal(await labels(a.w, message.messageId), 1);
			assert.equal(await labels(a.w, copyId), 0);
		});
	}
});

const REFUSABLE = KINDS.filter((kind) => kind !== "filing");

describe("a mail that the server refused to move or delete", () => {
	/** The server keeps the mail where it is, and Remit shows that. */
	const refuse = async (
		kind: Kind,
		{ w }: Arranged,
		job: Job,
		message: SeededMessage,
	): Promise<void> => {
		w.imap.uidplus = false;
		for (const attempt of ATTEMPTS) {
			if (kind === "permanent delete") {
				w.imap.failNext.EXPUNGE = new ExpungeRefusedError("Projects");
			} else {
				w.imap.ignoreNext.add("MOVE");
			}
			const isDone = await run(job, w.ctx(), attempt).then(
				() => true,
				() => false,
			);
			if (isDone) break;
		}
		w.imap.uidplus = true;
		await assertShown(w, message, kind, REFUSED_SYNC_STATUS);
	};

	const refused = async (kind: Kind) => {
		const a = await askedFor(kind);
		await refuse(kind, a, a.job, a.message);
		await a.finish();
		return a;
	};

	for (const kind of REFUSABLE) {
		it(`still shows after later syncs while it is in its folder, and no search is sent (${kind})`, async () => {
			const { w, folders, finish, message } = await refused(kind);

			for (let round = 0; round < 3; round += 1) {
				await w.message(folders.Projects);
				await w.sync(folders.Projects.mailboxId);
				assert.equal(await finish(), 0);
			}

			await assertShown(w, message, kind, REFUSED_SYNC_STATUS);
			assert.deepEqual(w.imap.commands("LIST"), []);
		});

		it(`goes along with its category and label when another program moves it (${kind})`, async () => {
			const { w, folders, finish, message } = await refused(kind);
			const { messageId } = message;
			await w.client.message.update(messageId, {
				category: MessageCategory.newsletter,
			});
			await w.client.messageLabel.apply({
				accountConfigId: w.account.accountConfigId,
				messageId,
				labelId: LABEL,
			});
			w.imap.expunge("Projects", message.uid);
			const uid = w.imap.deliver("Archive", mail(message.messageIdHeader));

			await w.sync(folders.Projects.mailboxId);
			await finish();

			const row = await w.row(messageId);
			assert.equal(row?.mailboxId, folders.Archive.mailboxId);
			assert.equal(row?.uid, uid);
			assert.equal(row?.category, MessageCategory.newsletter);
			assert.equal(abandonedMutationOf(row), MessageMutation.none);
			assert.equal(await labels(w, messageId), 1);
		});

		it(`goes when another program erased it (${kind})`, async () => {
			const { w, folders, finish, message } = await refused(kind);
			w.imap.expunge("Projects", message.uid);

			await w.sync(folders.Projects.mailboxId);

			assert.equal(await finish(), 1);
			assert.equal(await w.row(message.messageId), undefined);
		});

		it(`stays when the server can hold it without showing it (${kind})`, async () => {
			const { w, folders, finish, message } = await refused(kind);
			await w.folder("[Gmail]/Drafts", {
				specialUse: MailboxSpecialUse.Drafts,
			});
			w.imap.expunge("Projects", message.uid);

			await w.sync(folders.Projects.mailboxId);
			assert.equal(await finish(), 1);
			await assertShown(w, message, kind, MessageSyncStatus.abandoned);

			await w.message(folders.Projects);
			await w.sync(folders.Projects.mailboxId);
			assert.equal(await finish(), 0);
		});

		it(`stays as it is while a host has the search off, and goes once it is on (${kind})`, async () => {
			const { w, folders, finish, message } = await refused(kind);
			const ctx = w.ctx();
			const off = {
				...ctx,
				config: { ...ctx.config, isDepartedMailSearched: false },
			};
			w.imap.expunge("Projects", message.uid);

			const round = {
				type: "SYNC_MESSAGES",
				eventId: "round",
				timestamp: Date.now(),
				accountId: w.account.accountId,
				mailboxId: folders.Projects.mailboxId,
			} as const;
			assert.equal(await finish([round, round], off), 0);
			await assertShown(w, message, kind, REFUSED_SYNC_STATUS);

			await w.sync(folders.Projects.mailboxId);
			await finish();
			assert.equal(await w.row(message.messageId), undefined);
		});

		it(`has the app told by the next attempt when the first was cut off before that (${kind})`, async () => {
			const { w, job, sent } = await refused(kind);
			const before = (await w.undoneAt()) ?? 0;
			await new Promise((resolve) => setTimeout(resolve, 2));

			await run(job, w.ctx(), 2);

			assert.ok(((await w.undoneAt()) ?? 0) > before);
			assert.deepEqual(sent(), []);
		});
	}

	for (const kind of ["move to Trash", "permanent delete"] as const) {
		it(`gives its label to its copy, for each of the mails that another program took together (${kind})`, async () => {
			const a = await arrange();
			const { w, folders, finish, sent } = a;
			const mails = [];
			for (let at = 0; at < 2; at += 1) {
				const message = await labelled(w, folders.Projects);
				const copyId = await copyInArchive(a, message, "same");
				await finish();
				await askFor(
					kind,
					w,
					message.messageId,
					folders.Projects,
					folders.Trash,
				);
				const [job] = sent();
				assert.ok(job);
				await refuse(kind, a, job, message);
				await finish();
				mails.push({ message, copyId });
			}
			w.imap.empty("Projects");

			await w.sync(folders.Projects.mailboxId);
			assert.equal(await finish(), 1);

			for (const { message, copyId } of mails) {
				assert.equal(await w.row(message.messageId), undefined);
				assert.equal(await labels(w, copyId), 1);
			}
		});
	}
});
