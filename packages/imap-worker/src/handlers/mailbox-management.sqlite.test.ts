import assert from "node:assert/strict";
import { after, before, describe, it, type TestContext } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import {
	ConnectionState,
	MailboxSpecialUse,
	MailboxSyncStatus,
} from "@remit/domain-enums";
import { sqliteDatabasePathsFromEnv } from "@remit/drizzle-service";
import { openSqlite } from "@remit/drizzle-service/sqlite";
import {
	ExpungeRefusedError,
	type FolderDeleteRequest,
	MoveBrokenOffError,
	PlacementMoveService,
} from "@remit/mailbox-service";
import { imapError } from "@remit/mailbox-service/test-helpers/fake-imap";
import type { MailboxDeleteEvent, MailboxManagementEvent } from "../events.js";
import { processEvent } from "../processor.js";
import { mail, openStore, type World } from "../test-helpers/test-world.js";
import {
	processMailboxManagement,
	recordCreateOutcome,
} from "./mailbox-management.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

const lastEvent = (w: World, type: string): MailboxManagementEvent => {
	const event = w
		.queued()
		.filter((body) => body.type === type)
		.at(-1) as unknown as MailboxManagementEvent | undefined;
	assert.ok(event, `a ${type} was enqueued`);
	return event;
};

const run = (
	w: World,
	event: MailboxManagementEvent,
	receiveCount = 1,
	maxReceiveCount = 3,
) =>
	processMailboxManagement(
		event,
		w.ctx(),
		receiveCount,
		async () => maxReceiveCount,
	);

const mailbox = (
	w: World,
	mailboxId: string,
): Promise<MailboxItem | undefined> =>
	w.client.mailbox
		.listAllByAccount(w.account.accountId)
		.then((rows) => rows.find((row) => row.mailboxId === mailboxId));

/** A folder created through the service the API calls, not yet on the server. */
const requestCreate = async (
	w: World,
	path: string,
	subscribe?: boolean,
): Promise<{ mailboxId: string; event: MailboxManagementEvent }> => {
	const created = await w.client.mailboxQueue.createMailbox(
		{
			accountId: w.account.accountId,
			namespacePrefix: "",
			hierarchyDelimiter: "/",
			fullPath: path,
			uidValidity: 0,
			uidNext: 0,
			highestModseq: "0",
			messageCount: 0,
			unseenCount: 0,
			deletedCount: 0,
			totalSize: 0,
			lastSyncUid: 0,
			highWaterMarkUid: 0,
			lastMessageSyncAt: 0,
			statusRefused: false,
		},
		w.account.accountId,
		subscribe,
	);
	assert.equal(created.outcome, "Created");
	if (created.outcome !== "Created") throw new Error("path taken");
	return {
		mailboxId: created.mailbox.mailboxId,
		event: lastEvent(w, "MAILBOX_CREATE"),
	};
};

describe("creating a folder", () => {
	it("creates it on the server and settles the row on the server's UIDVALIDITY", async () => {
		const w = await store.world();
		const { mailboxId, event } = await requestCreate(w, "Receipts");

		await run(w, event);

		assert.ok(w.imap.hasFolder("Receipts"));
		const row = await mailbox(w, mailboxId);
		assert.equal(row?.syncStatus, MailboxSyncStatus.synced);
		assert.equal(row?.uidValidity, w.imap.uidValidityOf("Receipts"));
	});

	it("subscribes only when the request asks for it", async () => {
		const w = await store.world();
		const quiet = await requestCreate(w, "Quiet");
		const loud = await requestCreate(w, "Loud", true);

		await run(w, quiet.event);
		await run(w, loud.event);

		assert.deepEqual(w.imap.commands("SUBSCRIBE"), ["SUBSCRIBE Loud"]);
	});

	it("settles a folder the server already has as created", async () => {
		const w = await store.world();
		const { mailboxId, event } = await requestCreate(w, "Receipts");
		w.imap.addFolder("Receipts", { uidValidity: 7 });

		await run(w, event);

		assert.equal(
			(await mailbox(w, mailboxId))?.syncStatus,
			MailboxSyncStatus.synced,
		);
	});

	it("marks the folder failed with the server's reason and acks a refused create", async () => {
		const w = await store.world();
		const { mailboxId, event } = await requestCreate(w, "Receipts");
		w.imap.failNext.CREATE = imapError("NOPERM", "Permission denied");

		await run(w, event);

		const row = await mailbox(w, mailboxId);
		assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
		assert.equal(row?.syncFailureReason, "Permission denied");
	});

	// The two queues that carry creates can have different limits.
	for (const limit of [2, 4]) {
		it(`marks the folder failed on delivery ${limit} of ${limit}, and not before`, async () => {
			const w = await store.world();
			const { mailboxId, event } = await requestCreate(w, "Receipts");

			w.imap.failNext.CREATE = new Error("Connection reset");
			await assert.rejects(run(w, event, limit - 1, limit), /Connection reset/);
			const waiting = await mailbox(w, mailboxId);
			assert.equal(waiting?.syncStatus, MailboxSyncStatus.pending);

			w.imap.failNext.CREATE = new Error("Connection reset");
			await run(w, event, limit, limit);
			const row = await mailbox(w, mailboxId);
			assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
			assert.equal(row?.syncFailureReason, "Connection reset");
		});
	}

	it("marks the folder failed when the last attempt cannot read the account", async (t) => {
		const w = await store.world();
		const { mailboxId, event } = await requestCreate(w, "Receipts");
		t.mock.method(w.client.account, "get", async () => {
			throw new Error("database is locked");
		});

		await assert.rejects(run(w, event, 2), /database is locked/);
		const waiting = await mailbox(w, mailboxId);
		assert.equal(waiting?.syncStatus, MailboxSyncStatus.pending);

		await run(w, event, 3);
		const row = await mailbox(w, mailboxId);
		assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
	});

	it("sends no CREATE when the limit of its queue cannot be read", async () => {
		const w = await store.world();
		const { event } = await requestCreate(w, "Receipts");

		await assert.rejects(
			processMailboxManagement(event, w.ctx(), 1, async () => {
				throw new Error("no redrive policy");
			}),
			/no redrive policy/,
		);

		assert.deepEqual(w.imap.commands("CREATE"), []);
	});

	it("acks when the folder row was deleted before the create ran", async () => {
		const w = await store.world();
		const { mailboxId, event } = await requestCreate(w, "Receipts");
		await w.client.mailbox.delete(w.account.accountId, mailboxId);

		await run(w, event);

		assert.deepEqual(w.imap.commands("CREATE"), []);
	});

	it("sends no CREATE for a folder that failed while the create waited for the connection", async () => {
		const w = await store.world();
		const { mailboxId, event } = await requestCreate(w, "Receipts");
		const connection = w.imap.connection();
		const { disconnect } = w.scope();

		await processMailboxManagement(
			event,
			w.ctx({
				pool: w.connectVia(() => ({
					getConnection: async () => {
						await recordCreateOutcome(
							w.client.mailbox,
							w.account.accountId,
							mailboxId,
							MailboxSyncStatus.failed,
							"Out of attempts",
						);
						return connection;
					},
					disconnect,
				})),
			}),
			1,
			async () => 3,
		);

		assert.deepEqual(w.imap.commands("CREATE"), []);
		const row = await mailbox(w, mailboxId);
		assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
	});
});

// A trigger on the folder's row, so that only the local write fails.
const whileWritesFail = async (
	write: "DELETE" | "UPDATE",
	work: () => Promise<void>,
): Promise<void> => {
	const database = openSqlite({
		filename: sqliteDatabasePathsFromEnv().mail,
		mode: "open",
	});
	database.exec(
		`CREATE TRIGGER fail_row_write BEFORE ${write} ON mailbox BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
	);
	await work().finally(() => {
		database.exec("DROP TRIGGER fail_row_write");
		database.close();
	});
};

describe("a folder change that does not succeed at once", () => {
	const changes = {
		create: {
			waits: MailboxSyncStatus.pending,
			verb: "CREATE",
			lostWrite: "UPDATE",
			request: async (w: World) => requestCreate(w, "Projects"),
			land: (w: World) => {
				w.imap.createFolder("Projects");
			},
			endsAt: "Projects",
		},
		rename: {
			waits: MailboxSyncStatus.pending,
			verb: "RENAME",
			lostWrite: "UPDATE",
			request: async (w: World) => {
				const { mailboxId } = await w.folder("Work");
				await w.client.mailboxQueue.renameMailbox(
					mailboxId,
					"Projects",
					w.account.accountId,
				);
				return { mailboxId, event: lastEvent(w, "MAILBOX_RENAME") };
			},
			land: (w: World) => w.imap.renameFolder("Work", "Projects"),
			endsAt: "Projects",
		},
		delete: {
			waits: MailboxSyncStatus.deleting,
			verb: "DELETE",
			lostWrite: "DELETE",
			request: async (w: World) => {
				const { mailboxId } = await w.folder("Work");
				await w.client.mailboxQueue.deleteMailbox(
					mailboxId,
					w.account.accountId,
					{ permanent: true },
				);
				return { mailboxId, event: lastEvent(w, "MAILBOX_DELETE") };
			},
			land: (w: World) => w.imap.deleteFolder("Work"),
			endsAt: undefined,
		},
	} as const;

	for (const [name, change] of Object.entries(changes)) {
		const { waits, verb, lostWrite, request, land, endsAt } = change;

		const assertLanded = async (w: World, mailboxId: string) => {
			const row = await mailbox(w, mailboxId);
			assert.equal(row?.fullPath, endsAt);
			assert.equal(row?.syncStatus, endsAt && MailboxSyncStatus.synced);
			assert.deepEqual(w.imap.paths(), endsAt ? [endsAt] : []);
		};

		for (const { failure, hasLanded } of [
			{ failure: "was never carried out", hasLanded: false },
			{ failure: "landed and only lost its answer", hasLanded: true },
		]) {
			it(`runs a ${name} again when the first one ${failure}`, async () => {
				const w = await store.world();
				const { mailboxId, event } = await request(w);
				if (hasLanded) {
					const command = {
						create: "CREATE Projects",
						rename: "RENAME Work Projects",
						delete: "DELETE Work",
					}[name as keyof typeof changes];
					w.imap.justBefore.set(command, () => land(w));
					// The connection is gone, so nothing can ask where the folder is.
					if (name !== "create") {
						w.imap.failNext.LIST = new Error("Connection reset");
					}
				}
				w.imap.failNext[verb] = new Error("Connection reset");

				await assert.rejects(run(w, event, 1), /Connection reset/);
				assert.equal((await mailbox(w, mailboxId))?.syncStatus, waits);
				assert.equal(w.imap.justBefore.size, 0);

				await run(w, event, 2);
				await assertLanded(w, mailboxId);
			});
		}

		it(`ends a ${name} as failed with the reason on the last delivery, and is done with it`, async () => {
			const w = await store.world();
			const { mailboxId, event } = await request(w);
			w.imap.failNext[verb] = new Error("Connection reset");

			await run(w, event, 3);

			const row = await mailbox(w, mailboxId);
			assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
			assert.equal(row?.syncFailureReason, "Connection reset");
		});

		it(`ends a ${name} as failed when the account has to sign in`, async () => {
			const w = await store.world();
			const { mailboxId, event } = await request(w);
			await w.client.account.update(w.account.accountId, {
				connectionState: ConnectionState.ReauthRequired,
			});

			await run(w, event);

			const row = await mailbox(w, mailboxId);
			assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
			assert.match(row?.syncFailureReason ?? "", /has to sign in/);
		});

		it(`lets a ${name} that landed wait after its last delivery, and finishes it when it is sent again`, async () => {
			const w = await store.world();
			const { mailboxId, event } = await request(w);

			await whileWritesFail(lostWrite, () =>
				assert.rejects(run(w, event, 3), /did not finish/),
			);
			assert.equal((await mailbox(w, mailboxId))?.syncStatus, waits);

			await run(w, event, 1);
			await assertLanded(w, mailboxId);
		});
	}

	for (const [name, { verb, request }] of Object.entries(changes)) {
		for (const { removed, remove } of [
			{
				removed: "its account",
				remove: ({ client, account }: World) =>
					client.account.markRemoved(account.accountId, Date.now()),
			},
			{
				removed: "the whole Remit account",
				remove: ({ client, account }: World) =>
					client.accountConfig.update(account.accountConfigId, {
						deletedAt: Date.now(),
					}),
			},
		]) {
			it(`ends a ${name} when ${removed} is removed meanwhile`, async () => {
				const w = await store.world();
				const { event } = await request(w);
				const { getConnection, ...scope } = w.scope();

				await processMailboxManagement(
					event,
					w.ctx({
						pool: w.connectVia(() => ({
							...scope,
							getConnection: async () => {
								const connection = await getConnection();
								await remove(w);
								return connection;
							},
						})),
					}),
					1,
					async () => 3,
				);

				assert.deepEqual(w.imap.commands(verb), []);
			});
		}
	}

	it("lets a create wait after its last delivery when the server has the folder already", async () => {
		const w = await store.world();
		const { mailboxId, event } = await requestCreate(w, "Projects");
		w.imap.addFolder("Projects");
		w.imap.failNext.CREATE = imapError("ALREADYEXISTS", "Mailbox exists");

		await whileWritesFail("UPDATE", () =>
			assert.rejects(run(w, event, 3), /did not finish/),
		);

		assert.equal(
			(await mailbox(w, mailboxId))?.syncStatus,
			MailboxSyncStatus.pending,
		);
	});

	it("marks the children of a rename failed too, each with its own target", async () => {
		const w = await store.world();
		const work = await w.folder("Work");
		const child = await w.folder("Work/Clients");
		await w.client.mailboxQueue.renameMailbox(
			work.mailboxId,
			"Projects",
			w.account.accountId,
		);
		w.imap.failNext.RENAME = new Error("Connection reset");

		await run(w, lastEvent(w, "MAILBOX_RENAME"), 3);

		const row = await mailbox(w, child.mailboxId);
		assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
		assert.equal(row?.fullPath, "Work/Clients");
		assert.equal(row?.pendingPath, "Projects/Clients");
	});

	it("moves the rest of the mail out on the next delivery when the connection drops", async () => {
		const w = await store.world();
		await w.folder("Archive");
		const old = await w.folder("Old");
		await w.message(old);
		await w.client.mailboxQueue.deleteMailbox(
			old.mailboxId,
			w.account.accountId,
			{ moveMailTo: "Archive" },
		);
		const event = lastEvent(w, "MAILBOX_DELETE");
		w.imap.failNext.MOVE = new Error("Connection reset");

		await assert.rejects(run(w, event, 1), /Connection reset/);
		assert.equal(
			(await mailbox(w, old.mailboxId))?.syncStatus,
			MailboxSyncStatus.deleting,
		);

		await run(w, event, 2);
		assert.equal(await mailbox(w, old.mailboxId), undefined);
		assert.equal(w.imap.messages("Archive").length, 1);
	});

	it("does not run a move again that broke off halfway on a server without MOVE", async () => {
		const w = await store.world();
		await w.folder("Archive");
		const old = await w.folder("Old");
		await w.message(old);
		await w.client.mailboxQueue.deleteMailbox(
			old.mailboxId,
			w.account.accountId,
			{ moveMailTo: "Archive" },
		);
		const event = lastEvent(w, "MAILBOX_DELETE");
		w.imap.failNext.MOVE = new MoveBrokenOffError("Old", "Archive");

		await run(w, event, 1);
		const row = await mailbox(w, old.mailboxId);
		assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
		assert.match(row?.syncFailureReason ?? "", /can be in both folders/);

		await run(w, event, 2);
		assert.equal(w.imap.commands("MOVE").length, 1);
	});

	it("reads the folder list again when it could not be read", async () => {
		const w = await store.world();
		const old = await w.folder("Old");
		await w.client.mailboxQueue.deleteMailbox(
			old.mailboxId,
			w.account.accountId,
			{ permanent: true },
		);
		const event = lastEvent(w, "MAILBOX_DELETE");
		w.imap.refusesStatus.add("Old");
		w.imap.failNext.LIST = new Error("Connection reset");

		await assert.rejects(run(w, event, 1), /Connection reset/);
		assert.equal(
			(await mailbox(w, old.mailboxId))?.syncStatus,
			MailboxSyncStatus.deleting,
		);

		w.imap.refusesStatus.delete("Old");
		await run(w, event, 2);
		assert.equal(await mailbox(w, old.mailboxId), undefined);
	});
});

describe("renaming a folder", () => {
	const arrange = async () => {
		const w = await store.world();
		const work = await w.folder("Work");
		const child = await w.folder("Work/Clients");
		const message = await w.message(child);
		await w.client.mailboxQueue.renameMailbox(
			work.mailboxId,
			"Projects",
			w.account.accountId,
		);
		return { w, work, child, message, event: lastEvent(w, "MAILBOX_RENAME") };
	};

	it("renames on the server and settles the folder and its children onto the new path", async () => {
		const { w, work, child, event } = await arrange();

		await run(w, event);

		assert.ok(w.imap.hasFolder("Projects/Clients"));
		assert.equal((await mailbox(w, work.mailboxId))?.fullPath, "Projects");
		const settledChild = await mailbox(w, child.mailboxId);
		assert.equal(settledChild?.fullPath, "Projects/Clients");
		assert.equal(settledChild?.syncStatus, MailboxSyncStatus.synced);
	});

	it("fails at once and keeps the mail when another program took the folder, also when asked again", async () => {
		const { w, work, child, message, event } = await arrange();
		w.imap.removeFolder("Work");
		w.imap.removeFolder("Work/Clients");
		const assertFailed = async (target: string) => {
			for (const [{ mailboxId }, fullPath, pendingPath] of [
				[work, "Work", target],
				[child, "Work/Clients", `${target}/Clients`],
			] as const) {
				const row = await mailbox(w, mailboxId);
				assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
				assert.equal(row?.fullPath, fullPath);
				assert.equal(row?.pendingPath, pendingPath);
				assert.match(row?.syncFailureReason ?? "", /no longer has a folder/);
			}
			const row = await w.row(message.messageId);
			assert.deepEqual(
				[row?.mailboxId, row?.status],
				[child.mailboxId, "active"],
			);
		};

		await run(w, event, 1);
		await assertFailed("Projects");

		await w.client.mailboxQueue.renameMailbox(
			work.mailboxId,
			"Jobs",
			w.account.accountId,
		);
		await run(w, lastEvent(w, "MAILBOX_RENAME"), 1);
		await assertFailed("Jobs");
	});

	it("keeps the confirmed path and acks a refused rename", async () => {
		const { w, work, event } = await arrange();
		w.imap.failNext.RENAME = imapError("NOPERM", "Permission denied");

		await run(w, event);

		const row = await mailbox(w, work.mailboxId);
		assert.equal(row?.fullPath, "Work");
		assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
		assert.ok(w.imap.hasFolder("Work"));
	});

	it("fails at once when another client took the name", async () => {
		const { w, work, event } = await arrange();
		w.imap.addFolder("Projects");
		w.imap.failNext.RENAME = imapError("ALREADYEXISTS", "Mailbox exists");

		await run(w, event, 1);

		const row = await mailbox(w, work.mailboxId);
		assert.equal(row?.fullPath, "Work");
		assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
		assert.equal(row?.syncFailureReason, "Mailbox exists");
	});

	it("keeps the folder at its path when a rename onto an existing folder fails without a code", async () => {
		const { w, work, event } = await arrange();
		w.imap.addFolder("Projects");
		w.imap.failNext.RENAME = new Error("Command failed");

		await run(w, event, 3);

		const row = await mailbox(w, work.mailboxId);
		assert.equal(row?.fullPath, "Work");
		assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
	});

	it("leaves another folder alone that took the path of an earlier rename", async () => {
		const { w, work, event } = await arrange();
		const { accountId } = w.account;
		const { mailboxQueue } = w.client;
		w.imap.failNext.RENAME = imapError("NOPERM", "Permission denied");
		await run(w, event, 1);
		await mailboxQueue.renameMailbox(work.mailboxId, "Jobs", accountId);
		await run(w, lastEvent(w, "MAILBOX_RENAME"));
		w.imap.addFolder("Work");
		await mailboxQueue.renameMailbox(work.mailboxId, "Projects", accountId);

		await run(w, event, 2);
		assert.ok(w.imap.hasFolder("Work"));

		await run(w, lastEvent(w, "MAILBOX_RENAME"));
		assert.equal((await mailbox(w, work.mailboxId))?.fullPath, "Projects");
	});

	it("issues no RENAME when a redelivery finds the rename already settled", async () => {
		const { w, event } = await arrange();
		await run(w, event);

		await run(w, event);

		assert.equal(w.imap.commands("RENAME").length, 1);
	});
});

describe("deleting a folder", () => {
	const arrange = async () => {
		const w = await store.world();
		const old = await w.folder("Old");
		const message = await w.message(old);
		await w.client.mailboxQueue.deleteMailbox(
			old.mailboxId,
			w.account.accountId,
			{ permanent: true },
		);
		return { w, old, message, event: lastEvent(w, "MAILBOX_DELETE") };
	};

	it("deletes it on the server and removes the folder and its mail", async () => {
		const { w, old, message, event } = await arrange();

		await run(w, event);

		assert.equal(w.imap.hasFolder("Old"), false);
		assert.equal(await mailbox(w, old.mailboxId), undefined);
		assert.equal(await w.row(message.messageId), undefined);
	});

	it("removes the folder and its mail when the server no longer has it", async () => {
		const { w, old, message, event } = await arrange();
		w.imap.removeFolder("Old");

		await run(w, event);

		assert.equal(await mailbox(w, old.mailboxId), undefined);
		assert.equal(await w.row(message.messageId), undefined);
	});

	it("marks the folder failed, keeps its mail and acks a refused erase", async () => {
		const { w, old, message, event } = await arrange();
		w.imap.failNext.EXPUNGE = new ExpungeRefusedError("Old");

		await run(w, event);

		assert.equal(
			(await mailbox(w, old.mailboxId))?.syncStatus,
			MailboxSyncStatus.failed,
		);
		assert.ok(await w.row(message.messageId));
		assert.ok(w.imap.hasFolder("Old"));
	});

	it("keeps a folder the server still holds mail in when the delete must not take mail", async () => {
		const w = await store.world();
		const old = await w.folder("Old");
		await w.message(old);
		await w.client.mailboxQueue.deleteMailbox(
			old.mailboxId,
			w.account.accountId,
			{},
		);

		await run(w, lastEvent(w, "MAILBOX_DELETE"));

		const kept = await mailbox(w, old.mailboxId);
		assert.equal(kept?.syncStatus, MailboxSyncStatus.failed);
		assert.match(
			kept?.syncFailureReason ?? "",
			/still holds 1 message on the mail server/,
		);
		assert.deepEqual(w.imap.commands("DELETE"), []);
		assert.ok(w.imap.hasFolder("Old"));
	});

	describe("that gets new mail", () => {
		const arrive = async () => {
			const w = await store.world();
			await w.folder("Archive");
			const inbox = await w.folder("INBOX");
			const old = await w.folder("Old");
			const read = await w.message(old);
			const { accountConfigId, accountId } = w.account;
			const late = "<late@example.com>";
			const deliverLate = () => {
				w.imap.deliver("Old", mail(late));
			};
			const press = (options: FolderDeleteRequest) =>
				w.client.mailboxQueue.deleteMailbox(old.mailboxId, accountId, options);
			const runDelete = (delivery = 1) =>
				run(w, lastEvent(w, "MAILBOX_DELETE"), delivery);
			const held = (path: string) =>
				w.imap.messages(path).map(({ messageIdHeader }) => messageIdHeader);
			const moveIn = async () => {
				const moved = await w.message(inbox);
				await w.client.messageMove.moveMessage(
					accountConfigId,
					moved.messageId,
					old.mailboxId,
					accountId,
					inbox.mailboxId,
				);
				await processEvent(
					w.queued().at(-1) as never,
					w.ctx(),
					1,
					async () => 3,
				);
				return moved;
			};
			const assertFailed = async (reason: RegExp) => {
				const row = await mailbox(w, old.mailboxId);
				assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
				assert.match(row?.syncFailureReason ?? "", reason);
				assert.deepEqual(w.imap.commands("DELETE"), []);
			};
			return {
				w,
				old,
				read,
				late,
				deliverLate,
				press,
				runDelete,
				held,
				moveIn,
				assertFailed,
			};
		};

		for (const { options, command, archived } of [
			{ options: { permanent: true }, command: "EXPUNGE Old 1:1", archived: 0 },
			{
				options: { moveMailTo: "Archive" },
				command: "MOVE Old 1:1 Archive",
				archived: 1,
			},
		]) {
			for (const moment of ["SELECT Old", command, "CLOSE Old"]) {
				it(`stays with only that mail, on ${JSON.stringify(options)} and mail just before ${moment}`, async () => {
					const { w, old, read, late, deliverLate, press, runDelete, held } =
						await arrive();
					await press(options);
					w.imap.justBefore.set(moment, deliverLate);

					await runDelete();

					assert.deepEqual(held("Old"), [late]);
					assert.equal(held("Archive").length, archived);
					assert.deepEqual(w.imap.commands("DELETE"), []);
					const row = await mailbox(w, old.mailboxId);
					assert.equal(row?.syncStatus, MailboxSyncStatus.synced);
					assert.equal(await w.row(read.messageId), undefined);

					await w.sync(old.mailboxId);
					const listed = await w.client.message.listAllByMailbox(old.mailboxId);
					assert.deepEqual(
						listed.map(({ uid }) => uid),
						w.imap.uids("Old"),
					);
				});
			}
		}

		it("stays when it was empty before", async () => {
			const { w, old, read, late, deliverLate, press, runDelete, held } =
				await arrive();
			w.imap.expunge("Old", read.uid);
			await w.sync(old.mailboxId);
			await press({ permanent: true });
			deliverLate();

			await runDelete();

			assert.deepEqual(held("Old"), [late]);
			const row = await mailbox(w, old.mailboxId);
			assert.equal(row?.syncStatus, MailboxSyncStatus.synced);
		});

		it("goes with the mail that Remit moved in since it last read the folder", async () => {
			const { w, press, runDelete, moveIn, held } = await arrive();
			await moveIn();
			assert.equal(held("Old").length, 2);
			await press({ permanent: true });

			await runDelete();

			assert.equal(w.imap.hasFolder("Old"), false);
		});

		it("stays with mail whose row was written after the delete", async (t) => {
			t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
			const { w, press, runDelete, moveIn, held } = await arrive();
			const { messageId, messageIdHeader } = await moveIn();
			await press({ permanent: true });
			t.mock.timers.tick(1000);
			await w.client.message.update(messageId, { category: "newsletter" });

			await runDelete();

			assert.deepEqual(held("Old"), [messageIdHeader]);
		});

		it("stays as failed when nobody has read it yet", async () => {
			const { w, old, press, runDelete, held, assertFailed } = await arrive();
			await w.client.mailbox.update(w.account.accountId, old.mailboxId, {
				highWaterMarkUid: 0,
			});
			await press({ permanent: true });

			await runDelete();

			await assertFailed(/still holds 1 message/);
			assert.equal(held("Old").length, 1);
		});

		it("keeps all mail when its delete was queued by an earlier version", async () => {
			const { w, press, held, assertFailed } = await arrive();
			await press({ permanent: true });
			const { lastUid: _, ...earlier } = lastEvent(
				w,
				"MAILBOX_DELETE",
			) as MailboxDeleteEvent;

			await run(w, earlier);

			await assertFailed(/still holds 1 message/);
			assert.equal(held("Old").length, 1);
		});

		it("keeps all mail when the server lists less than it says it holds", async () => {
			const { w, press, held, assertFailed } = await arrive();
			await press({ permanent: true });
			const connection = w.imap.connection();
			connection.search = async () => [];
			const { disconnect } = w.scope();

			await processMailboxManagement(
				lastEvent(w, "MAILBOX_DELETE"),
				w.ctx({
					pool: w.connectVia(() => ({
						getConnection: async () => connection,
						disconnect,
					})),
				}),
				1,
				async () => 3,
			);

			await assertFailed(/did not list all mail/);
			assert.equal(held("Old").length, 1);
		});

		it("keeps all mail when the server can only erase it together with mail that arrived later", async () => {
			const { w, press, runDelete, held, assertFailed } = await arrive();
			await press({ permanent: true });
			w.imap.uidplus = false;
			w.imap.deliver("Old", mail("<late@example.com>"), {
				flags: ["\\Deleted"],
			});

			await runDelete();

			await assertFailed(/Other mail is marked as deleted/);
			assert.equal(held("Old").length, 2);
		});

		it("leaves a folder alone that takes the path just before it is opened", async () => {
			const { w, old, late, deliverLate, press, runDelete, held } =
				await arrive();
			await press({ permanent: true });
			w.imap.justBefore.set("SELECT Old", () => {
				w.imap.removeFolder("Old");
				w.imap.addFolder("Old", { uidValidity: old.uidValidity + 1 });
				deliverLate();
			});

			await runDelete();

			assert.deepEqual(held("Old"), [late]);
			assert.equal(await mailbox(w, old.mailboxId), undefined);
		});
	});

	describe("beside mail that is still on its way", () => {
		const folders = async () => {
			const w = await store.world();
			const inbox = await w.folder("INBOX");
			const old = await w.folder("Old");
			const kept = await w.folder("Kept");
			const other = await w.folder("Other");
			await w.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
			const inOld = await w.message(old);
			const inInbox = await w.message(inbox);
			const { accountConfigId, accountId } = w.account;
			const { messageMove } = w.client;
			const filing = new PlacementMoveService({
				messageService: w.client.message,
				markerService: w.client.placementMove,
				addressService: w.client.address,
				mailboxSpecialUseService: w.client.mailboxSpecialUse,
				mailboxService: w.client.mailbox,
				queue: w.client.queues.messageManagement,
			});
			const press = {
				"a move out by a filter": () =>
					filing.moveMessage(
						accountConfigId,
						inOld.messageId,
						kept.mailboxId,
						accountId,
						old.mailboxId,
					),
				"a move out": () =>
					messageMove.moveMessage(
						accountConfigId,
						inOld.messageId,
						kept.mailboxId,
						accountId,
						old.mailboxId,
					),
				"a copy out": () =>
					messageMove.copyMessage(
						accountConfigId,
						inOld.messageId,
						kept.mailboxId,
						accountId,
					),
				"a second copy out, after the first moved on": async () => {
					const copy = () =>
						messageMove.copyMessage(
							accountConfigId,
							inOld.messageId,
							kept.mailboxId,
							accountId,
						);
					const runLast = () =>
						processEvent(w.queued().at(-1) as never, w.ctx(), 1, async () => 3);
					const firstId = await copy();
					await runLast();
					await messageMove.moveMessage(
						accountConfigId,
						firstId,
						other.mailboxId,
						accountId,
						kept.mailboxId,
					);
					await runLast();
					await copy();
				},
				"a move to Trash": () =>
					messageMove.deleteMessage(
						accountConfigId,
						inOld.messageId,
						accountId,
					),
				"a move in": () =>
					messageMove.moveMessage(
						accountConfigId,
						inInbox.messageId,
						old.mailboxId,
						accountId,
						inbox.mailboxId,
					),
				"a copy in": () =>
					messageMove.copyMessage(
						accountConfigId,
						inInbox.messageId,
						old.mailboxId,
						accountId,
					),
				"a move between other folders": () =>
					messageMove.moveMessage(
						accountConfigId,
						inInbox.messageId,
						kept.mailboxId,
						accountId,
						inbox.mailboxId,
					),
				"a copy between other folders": () =>
					messageMove.copyMessage(
						accountConfigId,
						inInbox.messageId,
						kept.mailboxId,
						accountId,
					),
			};
			const pressDelete = (options: FolderDeleteRequest) =>
				w.client.mailboxQueue.deleteMailbox(old.mailboxId, accountId, options);
			const holding = ({ messageIdHeader }: { messageIdHeader: string }) =>
				w.imap
					.paths()
					.filter((path) => w.imap.uids(path, messageIdHeader).length > 0);
			return {
				w,
				old,
				kept,
				other,
				inOld,
				inInbox,
				press,
				pressDelete,
				holding,
			};
		};

		const erases = { permanent: true };
		for (const { waiting, mail, options, endsIn } of [
			{
				waiting: "a move out",
				mail: "inOld",
				options: erases,
				endsIn: ["Kept"],
			},
			{
				waiting: "a move out",
				mail: "inOld",
				options: { moveMailTo: "Other" },
				endsIn: ["Kept"],
			},
			{
				waiting: "a move out by a filter",
				mail: "inOld",
				options: erases,
				endsIn: ["Kept"],
			},
			{
				waiting: "a copy out",
				mail: "inOld",
				options: erases,
				endsIn: ["Old", "Kept"],
			},
			{
				waiting: "a second copy out, after the first moved on",
				mail: "inOld",
				options: erases,
				endsIn: ["Old", "Kept", "Other"],
			},
			{
				waiting: "a move to Trash",
				mail: "inOld",
				options: erases,
				endsIn: ["Trash"],
			},
			{
				waiting: "a move in",
				mail: "inInbox",
				options: erases,
				endsIn: ["Old"],
			},
			{
				waiting: "a copy in",
				mail: "inInbox",
				options: erases,
				endsIn: ["INBOX", "Old"],
			},
		] as const) {
			it(`keeps the folder until ${waiting} has run, with ${JSON.stringify(options)}`, async () => {
				const world = await folders();
				const { w, old, press, pressDelete, holding } = world;
				const mailOnTheWay = world[mail];
				await press[waiting]();
				const event = w.queued().at(-1);
				await pressDelete(options);

				await run(w, lastEvent(w, "MAILBOX_DELETE"));

				assert.deepEqual(w.imap.commands("DELETE"), []);
				const kept = await mailbox(w, old.mailboxId);
				assert.equal(kept?.syncStatus, MailboxSyncStatus.failed);
				assert.match(
					kept?.syncFailureReason ?? "",
					/Mail is still on its way into or out of this folder/,
				);

				await processEvent(event as never, w.ctx(), 1, async () => 3);
				assert.deepEqual(holding(mailOnTheWay).sort(), [...endsIn].sort());

				await pressDelete(erases);
				await run(w, lastEvent(w, "MAILBOX_DELETE"));
				assert.equal(w.imap.hasFolder("Old"), false);
				assert.deepEqual(
					holding(mailOnTheWay),
					endsIn.filter((path) => path !== "Old"),
				);
			});
		}

		const refuse = async (
			w: World,
			verb: "COPY" | "MOVE",
			job: ReturnType<World["queued"]>[number] | undefined,
		) => {
			w.imap.failNext[verb] = imapError("NOPERM", "Permission denied");
			await processEvent(job as never, w.ctx(), 3, async () => 3);
		};

		for (const [waiting, verb] of [
			["a copy out", "COPY"],
			["a move out", "MOVE"],
			["a move to Trash", "MOVE"],
			["a move out by a filter", "MOVE"],
		] as const) {
			it(`keeps the folder and says why when the server refuses ${waiting}`, async () => {
				const { w, old, inOld, press, pressDelete, holding } = await folders();
				await press[waiting]();
				const job = w.queued().at(-1);
				await pressDelete(erases);

				await refuse(w, verb, job);
				const kept = await mailbox(w, old.mailboxId);
				assert.equal(kept?.syncStatus, MailboxSyncStatus.failed);
				assert.match(kept?.syncFailureReason ?? "", /could not be made/);

				await run(w, lastEvent(w, "MAILBOX_DELETE"));
				assert.deepEqual(await mailbox(w, old.mailboxId), kept);
				assert.deepEqual(holding(inOld), ["Old"]);

				await pressDelete(erases);
				await run(w, lastEvent(w, "MAILBOX_DELETE"));
				assert.equal(w.imap.hasFolder("Old"), false);
				assert.deepEqual(holding(inOld), []);
			});
		}

		for (const why of ["its target is gone", "its mail has no UID"] as const) {
			it(`keeps the folder when a filing goes back because ${why}`, async () => {
				const { w, kept, inOld, press, pressDelete, holding } = await folders();
				await press["a move out by a filter"]();
				const push = w.queued().at(-1);
				if (why === "its target is gone") {
					w.imap.removeFolder("Kept");
					await w.client.mailbox.deleteOnceEmpty(kept);
				} else {
					await w.client.message.transitionPlacement(
						inOld.messageId,
						{ status: "moving" },
						{ uid: 0, originalUid: 0 },
					);
				}
				await pressDelete(erases);

				await processEvent(push as never, w.ctx(), 1, async () => 3);
				await run(w, lastEvent(w, "MAILBOX_DELETE"));

				assert.deepEqual(holding(inOld), ["Old"]);
			});
		}

		it("keeps the folder that the original is on its way into when the server refuses its copy", async () => {
			const { w, inInbox, press, pressDelete, holding } = await folders();
			await press["a copy between other folders"]();
			const copy = w.queued().at(-1);
			await press["a move in"]();
			const move = w.queued().at(-1);
			await pressDelete(erases);

			await refuse(w, "COPY", copy);
			await processEvent(move as never, w.ctx(), 1, async () => 3);
			await run(w, lastEvent(w, "MAILBOX_DELETE"));

			assert.deepEqual(holding(inInbox), ["Old"]);
		});

		it("keeps the folder when the server refuses a copy out while the delete runs", async (t) => {
			const { w, old, inOld, press, pressDelete, holding } = await folders();
			await press["a copy out"]();
			const copy = w.queued().at(-1);
			await pressDelete(erases);
			const { message } = w.client;
			const look = message.hasPlacementOnTheWay.bind(message);
			t.mock.method(
				message,
				"hasPlacementOnTheWay",
				async (mailboxId: string) => {
					await refuse(w, "COPY", copy);
					return look(mailboxId);
				},
			);

			await run(w, lastEvent(w, "MAILBOX_DELETE"));

			assert.match(
				(await mailbox(w, old.mailboxId))?.syncFailureReason ?? "",
				/could not be made/,
			);
			assert.deepEqual(holding(inOld), ["Old"]);
		});

		it("keeps the folder when the job is cut off before it ends the delete", async (t) => {
			const { w, old, inOld, press, pressDelete, holding } = await folders();
			await press["a copy out"]();
			const copy = w.queued().at(-1);
			await pressDelete(erases);
			t.mock.method(
				w.client.mailbox,
				"transition",
				() => Promise.reject(new Error("cut off")),
				{ times: 1 },
			);
			await assert.rejects(refuse(w, "COPY", copy), /cut off/);

			await processEvent(copy as never, w.ctx(), 3, async () => 3);
			await run(w, lastEvent(w, "MAILBOX_DELETE"));

			assert.match(
				(await mailbox(w, old.mailboxId))?.syncFailureReason ?? "",
				/could not be made/,
			);
			assert.deepEqual(holding(inOld), ["Old"]);
		});

		it("waits for a copy into a folder that is gone", async () => {
			const { w, kept, inOld, press, pressDelete, holding } = await folders();
			await press["a copy out"]();
			const copy = w.queued().at(-1);
			w.imap.removeFolder("Kept");
			await w.client.mailbox.deleteOnceEmpty(kept);
			await pressDelete(erases);

			await run(w, lastEvent(w, "MAILBOX_DELETE"));
			assert.deepEqual(holding(inOld), ["Old"]);

			await processEvent(copy as never, w.ctx(), 1, async () => 3);
			await pressDelete(erases);
			await run(w, lastEvent(w, "MAILBOX_DELETE"));
			assert.equal(w.imap.hasFolder("Old"), false);
		});

		for (const change of ["delete", "rename"] as const) {
			it(`leaves a folder that is already gone to the folder sync, on a ${change}`, async () => {
				const { w, old, inInbox, press, pressDelete } = await folders();
				await press["a move in"]();
				const move = w.queued().at(-1);
				w.imap.removeFolder("Old");
				if (change === "delete") {
					await pressDelete(erases);
					await run(w, lastEvent(w, "MAILBOX_DELETE"));
				} else {
					await w.client.mailboxQueue.renameMailbox(
						old.mailboxId,
						"New",
						w.account.accountId,
					);
					await run(w, lastEvent(w, "MAILBOX_RENAME"));
				}

				const failed = await mailbox(w, old.mailboxId);
				assert.equal(failed?.syncStatus, MailboxSyncStatus.failed);

				await w.client.mailbox.delete(w.account.accountId, old.mailboxId);
				await processEvent(move as never, w.ctx(), 1, async () => 3);
				const row = await w.row(inInbox.messageId);
				assert.deepEqual([row?.uid, row?.status], [inInbox.uid, "active"]);
			});
		}

		for (const elsewhere of [
			"a move between other folders",
			"a copy between other folders",
		] as const) {
			it(`deletes the folder while ${elsewhere} waits`, async () => {
				const { w, press, pressDelete } = await folders();
				await press[elsewhere]();
				await pressDelete(erases);

				await run(w, lastEvent(w, "MAILBOX_DELETE"));

				assert.equal(w.imap.hasFolder("Old"), false);
			});
		}

		// The delete looks once for mail on its way, so nothing may start after it
		// was recorded, also not a move that looked at its folders just before.
		for (const { late, mail, write } of [
			{ late: "a move out", mail: "inOld", write: "transitionPlacement" },
			{ late: "a copy out", mail: "inOld", write: "copyMessage" },
			{ late: "a move in", mail: "inInbox", write: "transitionPlacement" },
			{ late: "a copy in", mail: "inInbox", write: "copyMessage" },
		] as const) {
			const refused = async (
				world: Awaited<ReturnType<typeof folders>>,
				error: { name: string; message?: string },
			) => {
				const { w, inInbox, press, holding } = world;
				const { messageId } = world[mail];
				const before = await w.row(messageId);

				await assert.rejects(press[late](), error);

				assert.deepEqual(await w.row(messageId), before);
				assert.equal(w.queued().at(-1)?.type, "MAILBOX_DELETE");
				await run(w, lastEvent(w, "MAILBOX_DELETE"));
				assert.equal(w.imap.hasFolder("Old"), false);
				assert.deepEqual(holding(inInbox), ["INBOX"]);
				assert.ok(await w.row(inInbox.messageId));
			};
			const isBeingDeleted = {
				name: "MailboxNotSettledError",
				message: "“Old” is being deleted.",
			};

			it(`refuses ${late} once the delete is recorded, and says why`, async () => {
				const world = await folders();
				await world.pressDelete(erases);

				await refused(world, isBeingDeleted);
			});

			it(`refuses ${late} that looked at its folders just before the delete`, async (t) => {
				const world = await folders();
				const { message } = world.w.client;
				const store = message[write].bind(message) as (
					...args: unknown[]
				) => Promise<unknown>;
				t.mock.method(
					message,
					write,
					async (...args: unknown[]) => {
						await world.pressDelete(erases);
						return store(...args);
					},
					{ times: 1 },
				);

				await refused(
					world,
					write === "copyMessage"
						? isBeingDeleted
						: { name: "MessagePlacementUnsettledError" },
				);
			});
		}

		it("counts a mail that arrives while the delete looks for mail on its way", async (t) => {
			const { w, old, inOld, inInbox, press, pressDelete, holding } =
				await folders();
			w.imap.expunge("Old", inOld.uid);
			await press["a move in"]();
			const move = w.queued().at(-1);
			await pressDelete({});
			const { message } = w.client;
			const look = message.hasPlacementOnTheWay.bind(message);
			t.mock.method(
				message,
				"hasPlacementOnTheWay",
				async (mailboxId: string) => {
					await processEvent(move as never, w.ctx(), 1, async () => 3);
					return look(mailboxId);
				},
			);

			await run(w, lastEvent(w, "MAILBOX_DELETE"));

			assert.match(
				(await mailbox(w, old.mailboxId))?.syncFailureReason ?? "",
				/still holds 1 message/,
			);
			assert.deepEqual(holding(inInbox), ["Old"]);
		});

		it("keeps the copy of a request that came before the delete, when the same copy asked again is refused", async (t) => {
			const { w, inOld, press, pressDelete, holding } = await folders();
			const { message } = w.client;
			const store = message.copyMessage.bind(message);
			t.mock.method(
				message,
				"copyMessage",
				async (...args: Parameters<typeof store>) => {
					const stored = await store(...args);
					await press["a copy out"]();
					await pressDelete(erases);
					return stored;
				},
				{ times: 1 },
			);

			await assert.rejects(press["a copy out"](), {
				name: "MailboxNotSettledError",
			});
			const accepted = w.queued().filter(({ type }) => type === "MESSAGE_COPY");
			assert.equal(accepted.length, 1);
			await run(w, lastEvent(w, "MAILBOX_DELETE"));
			assert.equal(w.imap.hasFolder("Old"), true);

			await processEvent(accepted[0] as never, w.ctx(), 1, async () => 3);
			assert.deepEqual(holding(inOld).sort(), ["Kept", "Old"]);
		});

		it("answers that a move to Trash did not happen once the delete is recorded", async () => {
			const { w, inOld, press, pressDelete } = await folders();
			await pressDelete(erases);
			const before = await w.row(inOld.messageId);

			const { refusedMessageIds } = await press["a move to Trash"]();

			assert.deepEqual(refusedMessageIds, [inOld.messageId]);
			assert.deepEqual(await w.row(inOld.messageId), before);
			assert.equal(w.queued().at(-1)?.type, "MAILBOX_DELETE");
		});

		it("lets a filter move nothing out once the delete is recorded", async () => {
			const { w, inOld, press, pressDelete } = await folders();
			await pressDelete(erases);
			const before = await w.row(inOld.messageId);

			await press["a move out by a filter"]();

			assert.deepEqual(await w.row(inOld.messageId), before);
			assert.equal(w.queued().at(-1)?.type, "MAILBOX_DELETE");
			assert.equal(await w.client.placementMove.find(inOld.messageId), null);
		});
	});

	// Errors quote the folder's name, so a name that reads like "gone" must not
	// count as the server saying so.
	const emptinessChecks: Array<{
		outcome: string;
		inject: (w: World) => void;
	}> = [
		{
			outcome: "the server refuses the emptiness check",
			inject: (w) => w.imap.refusesStatus.add("Not Found"),
		},
		{
			outcome: "the connection drops during the emptiness check",
			inject: (w) => {
				w.imap.failNext.STATUS = new Error(
					"IMAP connection lost during STATUS of Not Found",
				);
			},
		},
	];
	for (const { outcome, inject } of emptinessChecks) {
		it(`keeps a folder named "Not Found" and its mail when ${outcome}`, async () => {
			const w = await store.world();
			const folder = await w.folder("Not Found");
			const message = await w.message(folder);
			await w.client.mailboxQueue.deleteMailbox(
				folder.mailboxId,
				w.account.accountId,
				{},
			);
			inject(w);

			await run(w, lastEvent(w, "MAILBOX_DELETE"), 3);

			const kept = await mailbox(w, folder.mailboxId);
			assert.equal(kept?.syncStatus, MailboxSyncStatus.failed);
			assert.ok(await w.row(message.messageId));
			assert.deepEqual(w.imap.commands("DELETE"), []);
		});
	}

	it('keeps a folder named "Not Found" when the server refuses the DELETE without a code', async () => {
		const w = await store.world();
		const folder = await w.folder("Not Found");
		await w.message(folder);
		await w.client.mailboxQueue.deleteMailbox(
			folder.mailboxId,
			w.account.accountId,
			{ permanent: true },
		);
		w.imap.failNext.DELETE = Object.assign(new Error("Command failed"), {
			responseText: "Cannot delete Not Found",
		});

		await run(w, lastEvent(w, "MAILBOX_DELETE"), 3);

		const kept = await mailbox(w, folder.mailboxId);
		assert.equal(kept?.syncStatus, MailboxSyncStatus.failed);
	});

	it("takes an explicit refusal over a listing that hides the folder", async () => {
		const { w, old, event } = await arrange();
		w.imap.hiddenFromList.add("Old");
		w.imap.failNext.DELETE = imapError("NOPERM", "Permission denied");

		await run(w, event);

		const kept = await mailbox(w, old.mailboxId);
		assert.equal(kept?.syncStatus, MailboxSyncStatus.failed);
	});

	for (const moveMailTo of [null, "Archive"]) {
		it(`settles a redelivery that finds the folder gone before the DELETE, moving mail to ${moveMailTo}`, async () => {
			const w = await store.world();
			const old = await w.folder("Old");
			const message = await w.message(old);
			await w.client.mailboxQueue.deleteMailbox(
				old.mailboxId,
				w.account.accountId,
				{ moveMailTo },
			);
			w.imap.removeFolder("Old");

			await run(w, lastEvent(w, "MAILBOX_DELETE"));

			assert.equal(await mailbox(w, old.mailboxId), undefined);
			assert.equal(await w.row(message.messageId), undefined);
		});
	}

	it("settles a redelivery that finds only the name the folder left for its children", async () => {
		const w = await store.world();
		const old = await w.folder("Old");
		const message = await w.message(old);
		await w.client.mailboxQueue.deleteMailbox(
			old.mailboxId,
			w.account.accountId,
			{},
		);
		w.imap.removeFolder("Old");
		w.imap.addFolder("Old", { attributes: ["\\Noselect"] });
		w.imap.refusesStatus.add("Old");

		await run(w, lastEvent(w, "MAILBOX_DELETE"));

		assert.equal(await mailbox(w, old.mailboxId), undefined);
		assert.equal(await w.row(message.messageId), undefined);
	});

	const unidentified: Array<{ outcome: string; inject: (w: World) => void }> = [
		{
			outcome: "the server refuses STATUS",
			inject: (w) => w.imap.refusesStatus.add("Old"),
		},
		{
			outcome: "the server leaves UIDVALIDITY out",
			inject: (w) => w.imap.setUidValidity("Old", 0),
		},
	];
	for (const { outcome, inject } of unidentified) {
		it(`keeps a folder when ${outcome}, even when its mail may go`, async () => {
			const { w, old, message, event } = await arrange();
			inject(w);

			await run(w, event);

			assert.equal(
				(await mailbox(w, old.mailboxId))?.syncStatus,
				MailboxSyncStatus.failed,
			);
			assert.ok(await w.row(message.messageId));
			assert.deepEqual(w.imap.commands("DELETE"), []);
		});
	}

	it("keeps a folder when the delete was queued before its event carried a UIDVALIDITY", async () => {
		const { w, old, event } = await arrange();
		const { uidValidity: _, ...older } = event as MailboxDeleteEvent;

		await run(w, older as MailboxManagementEvent);

		assert.equal(
			(await mailbox(w, old.mailboxId))?.syncStatus,
			MailboxSyncStatus.failed,
		);
		assert.deepEqual(w.imap.commands("DELETE"), []);
	});

	it("leaves a folder alone that takes the path while the mail is moved out", async () => {
		const w = await store.world();
		await w.folder("Trash");
		const old = await w.folder("Old");
		await w.message(old);
		await w.client.mailboxQueue.deleteMailbox(
			old.mailboxId,
			w.account.accountId,
			{ moveMailTo: "Trash" },
		);
		const connection = w.imap.connection();
		const { moveOut } = connection;
		connection.moveOut = async (uids, destination) => {
			const moved = await moveOut(uids, destination);
			w.imap.removeFolder("Old");
			w.imap.addFolder("Old", { uidValidity: old.uidValidity + 1 });
			return moved;
		};
		const { disconnect } = w.scope();

		await processMailboxManagement(
			lastEvent(w, "MAILBOX_DELETE"),
			w.ctx({
				pool: w.connectVia(() => ({
					getConnection: async () => connection,
					disconnect,
				})),
			}),
			1,
			async () => 3,
		);

		assert.equal(await mailbox(w, old.mailboxId), undefined);
		assert.deepEqual(w.imap.commands("DELETE"), []);
		assert.ok(w.imap.hasFolder("Old"));
	});

	const redeliveries = [
		{
			request: "a delete that may take mail",
			options: { permanent: true },
		},
		{
			request: "a delete that moves the mail first",
			options: { moveMailTo: "Trash" },
		},
	];
	for (const { request, options } of redeliveries) {
		it(`finishes ${request} on redelivery and leaves a folder recreated at its path alone`, async () => {
			const w = await store.world();
			await w.folder("Trash");
			const old = await w.folder("Old");
			const message = await w.message(old);
			await w.client.mailboxQueue.deleteMailbox(
				old.mailboxId,
				w.account.accountId,
				options,
			);
			const event = lastEvent(w, "MAILBOX_DELETE");
			// The mailbox row is the last thing the local removal deletes, so its
			// mail is already gone when this write fails.
			await whileWritesFail("DELETE", () =>
				assert.rejects(run(w, event), /local removal did not finish/),
			);
			assert.equal(await w.row(message.messageId), undefined);
			assert.equal(
				(await mailbox(w, old.mailboxId))?.syncStatus,
				MailboxSyncStatus.deleting,
			);
			const uidValidity = old.uidValidity + 1;
			w.imap.addFolder("Old", { uidValidity });
			w.imap.deliver("Old", mail("<recreated@example.com>"));
			// A sync that started before the delete still writes what it read.
			await w.client.mailbox.update(w.account.accountId, old.mailboxId, {
				uidValidity,
			});

			await run(w, event);

			assert.equal(await mailbox(w, old.mailboxId), undefined);
			assert.deepEqual(w.imap.commands("DELETE"), ["DELETE Old"]);
			assert.equal(w.imap.messages("Old").length, 1);
		});
	}

	const onlyIfEmpty = {};
	const earlierDeletes = [{ permanent: true }, { moveMailTo: "Archive" }];
	for (const earlier of earlierDeletes) {
		const request = JSON.stringify(earlier);

		const twoDeletes = async (t: TestContext) => {
			t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
			const w = await store.world();
			await w.folder("Archive");
			const { mailboxId } = await w.folder("Old");
			await w.message(
				await w.client.mailbox.get(w.account.accountId, mailboxId),
			);
			const press = async (options: FolderDeleteRequest) => {
				t.mock.timers.tick(1);
				await w.client.mailboxQueue.deleteMailbox(
					mailboxId,
					w.account.accountId,
					options,
				);
				return lastEvent(w, "MAILBOX_DELETE");
			};
			const assertMailStays = async () => {
				assert.deepEqual(w.imap.commands("DELETE"), []);
				assert.deepEqual(w.imap.commands("MOVE"), []);
				const waiting = await mailbox(w, mailboxId);
				assert.equal(waiting?.syncStatus, MailboxSyncStatus.deleting);

				await run(w, lastEvent(w, "MAILBOX_DELETE"));
				assert.deepEqual(w.imap.commands("DELETE"), []);
				const row = await mailbox(w, mailboxId);
				assert.equal(row?.syncStatus, MailboxSyncStatus.failed);
				assert.match(row?.syncFailureReason ?? "", /still holds 1 message/);
			};
			return { w, mailboxId, press, assertMailStays };
		};

		it(`leaves the mail to the delete the folder waits for when ${request} comes again`, async (t) => {
			const { w, mailboxId, press, assertMailStays } = await twoDeletes(t);
			const first = await press(earlier);
			w.imap.refusesStatus.add("Old");
			await run(w, first, 1);
			w.imap.refusesStatus.delete("Old");
			await press(onlyIfEmpty);

			await run(w, first, 2);
			await assertMailStays();

			await run(w, await press(earlier));
			assert.equal(await mailbox(w, mailboxId), undefined);
		});

		it(`leaves the mail alone when the folder waits for another delete while ${request} runs`, async (t) => {
			const { w, mailboxId, press, assertMailStays } = await twoDeletes(t);
			const first = await press(earlier);
			t.mock.method(
				w.client.message,
				"hasPlacementOnTheWay",
				async () => {
					await w.client.mailbox.transition(w.account.accountId, mailboxId, {
						from: [MailboxSyncStatus.deleting],
						to: MailboxSyncStatus.failed,
					});
					await press(onlyIfEmpty);
					return false;
				},
				{ times: 1 },
			);

			await run(w, first);

			await assertMailStays();
		});
	}

	it("does nothing for a delete of a path the folder has left", async () => {
		const w = await store.world();
		const old = await w.folder("Old");
		const message = await w.message(old);
		const { accountId } = w.account;
		const { mailboxQueue } = w.client;
		await mailboxQueue.deleteMailbox(old.mailboxId, accountId, {
			permanent: true,
		});
		const first = lastEvent(w, "MAILBOX_DELETE");
		w.imap.failNext.EXPUNGE = new ExpungeRefusedError("Old");
		await run(w, first, 1);
		await mailboxQueue.renameMailbox(old.mailboxId, "New", accountId);
		await run(w, lastEvent(w, "MAILBOX_RENAME"));
		await mailboxQueue.deleteMailbox(old.mailboxId, accountId, onlyIfEmpty);

		await run(w, first, 2);

		assert.equal(
			(await mailbox(w, old.mailboxId))?.syncStatus,
			MailboxSyncStatus.deleting,
		);
		assert.ok(await w.row(message.messageId));
	});

	it("issues no DELETE for a folder that is not being deleted", async () => {
		const w = await store.world();
		const kept = await w.folder("Kept");

		await run(w, {
			type: "MAILBOX_DELETE",
			eventId: "evt-stale",
			timestamp: Date.now(),
			accountId: w.account.accountId,
			mailboxId: kept.mailboxId,
			path: "Kept",
		} as MailboxManagementEvent);

		assert.deepEqual(w.imap.commands("DELETE"), []);
		assert.ok(await mailbox(w, kept.mailboxId));
	});
});
