/**
 * A delete, a move or a filing that finds its source folder gone: another mail
 * program removed or renamed the folder while the job waited. The job gives the
 * mail back to where it stood, and the next sync shows it where it is now (#1756).
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import {
	ConnectionState,
	MailboxSpecialUse,
	MessageCategory,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import { PlacementMoveService } from "@remit/mailbox-service";
import type {
	MessageDeleteEvent,
	MessageMoveEvent,
	PlacementMovePushEvent,
} from "../events.js";
import {
	redriveStrandedPlacements,
	STRANDED_PLACEMENT_AFTER_MILLIS,
} from "../scheduler/stranded-placement-redrive.js";
import {
	mail,
	openStore,
	type SeededMessage,
	type World,
} from "../test-helpers/test-world.js";
import type { ConnectionStateValue } from "../with-oauth-lifecycle.js";
import { handleMessageDelete } from "./message-delete.js";
import { handleMessageMove } from "./message-move.js";
import { handlePlacementMovePush } from "./placement-move-push.js";
import { syncMailboxes } from "./sync-mailboxes.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

type Kind = "move to Trash" | "permanent delete" | "move" | "filing";
type Job = MessageDeleteEvent | MessageMoveEvent | PlacementMovePushEvent;

const KINDS: Kind[] = ["move to Trash", "permanent delete", "move", "filing"];

interface Arranged {
	w: World;
	projects: MailboxItem;
	archive: MailboxItem;
	/** Where the job was to bring the mail. */
	destination: MailboxItem | undefined;
	message: SeededMessage;
	labelId: string;
	job: Job;
}

const ask = async (
	kind: Kind,
	{ client, account }: World,
	messageId: string,
	source: MailboxItem,
	destination: MailboxItem,
): Promise<void> => {
	const { accountId, accountConfigId } = account;
	if (kind === "move to Trash" || kind === "permanent delete") {
		await client.messageMove.deleteMessage(
			accountConfigId,
			messageId,
			accountId,
			{ permanent: kind === "permanent delete" },
		);
		return;
	}
	const mover =
		kind === "move"
			? client.messageMove
			: new PlacementMoveService({
					messageService: client.message,
					markerService: client.placementMove,
					addressService: client.address,
					mailboxSpecialUseService: client.mailboxSpecialUse,
					mailboxService: client.mailbox,
					queue: client.queues.messageManagement,
				});
	await mover.moveMessage(
		accountConfigId,
		messageId,
		destination.mailboxId,
		accountId,
		source.mailboxId,
	);
};

/** A mail in Projects with a category and a label, and a job that waits for it. */
const arrange = async (kind: Kind): Promise<Arranged> => {
	const w = await store.world();
	const { accountConfigId } = w.account;
	await w.folder("INBOX");
	const projects = await w.folder("Projects");
	const archive = await w.folder("Archive");
	const trash = await w.folder("Trash", {
		specialUse: MailboxSpecialUse.Trash,
	});
	const travel = await w.folder("Travel");
	const message = await w.message(projects);
	await w.client.message.update(message.messageId, {
		category: MessageCategory.newsletter,
	});
	const { labelId } = await w.client.label.create({
		accountConfigId,
		name: "Bills",
	});
	await w.client.messageLabel.apply({
		accountConfigId,
		messageId: message.messageId,
		labelId,
	});
	const destination = kind === "move to Trash" ? trash : travel;
	await ask(kind, w, message.messageId, projects, destination);
	return {
		w,
		projects,
		archive,
		destination: kind === "permanent delete" ? undefined : destination,
		message,
		labelId,
		job: w.queued().at(-1) as unknown as Job,
	};
};

const run = ({ w }: Arranged, job: Job, receiveCount = 1): Promise<void> => {
	switch (job.type) {
		case "MESSAGE_DELETE":
			return handleMessageDelete(job, w.ctx(), receiveCount);
		case "MESSAGE_MOVE":
			return handleMessageMove(job, w.ctx(), receiveCount);
		case "PLACEMENT_MOVE_PUSH":
			return handlePlacementMovePush(job, w.ctx(), receiveCount);
	}
};

const syncFolders = ({ w }: Arranged): Promise<void> =>
	syncMailboxes(
		{
			type: "SYNC_MAILBOXES",
			explicitRequest: true,
			eventId: "round",
			timestamp: Date.now(),
			accountId: w.account.accountId,
		},
		w.ctx(),
	);

/** The row of the folder goes without the folder sync, as when a request overtakes it. */
const dropRow = ({ w, projects }: Arranged): Promise<void> =>
	w.client.mailbox.delete(w.account.accountId, projects.mailboxId);

const setConnection = async (
	{ w }: Arranged,
	connectionState: ConnectionStateValue,
): Promise<void> => {
	await w.client.account.update(w.account.accountId, { connectionState });
};

/** Another mail program moves the mail to Archive and removes its folder. */
const takeAway = ({ w, message }: Arranged): void => {
	w.imap.deliver("Archive", mail(message.messageIdHeader));
	w.imap.removeFolder("Projects");
};

const pathNow = async ({ w }: Arranged, path: string): Promise<MailboxItem> => {
	const mailbox = (
		await w.client.mailbox.listAllByAccount(w.account.accountId)
	).find(({ fullPath }) => fullPath === path);
	assert.ok(mailbox, `${path} has a row`);
	return mailbox;
};

const assertGivenBack = async (
	{ w, projects, message }: Arranged,
	kind: Kind,
): Promise<void> => {
	const row = await w.row(message.messageId);
	assert.equal(row?.mailboxId, projects.mailboxId);
	assert.equal(row?.uid, message.uid);
	assert.equal(row?.status, MessageStatus.active);
	assert.equal(
		row?.syncStatus,
		kind === "filing" ? MessageSyncStatus.synced : MessageSyncStatus.abandoned,
	);
	assert.equal(
		row?.abandonedMutation,
		kind === "filing"
			? MessageMutation.none
			: kind === "move"
				? MessageMutation.move
				: MessageMutation.delete,
	);
	assert.equal(await w.client.placementMove.find(message.messageId), null);
	assert.ok(await w.undoneAt(), "the app is told");
};

/** The same mail, with what Remit knows about it, in this folder and no other. */
const assertShownIn = async (
	{ w, message, labelId }: Arranged,
	{ mailboxId, fullPath }: MailboxItem,
): Promise<void> => {
	const [uid] = w.imap.uids(fullPath, message.messageIdHeader);
	const row = await w.row(message.messageId);
	assert.equal(row?.mailboxId, mailboxId);
	assert.equal(row?.uid, uid);
	assert.equal(row?.status, MessageStatus.active);
	assert.equal(row?.category, MessageCategory.newsletter);
	assert.deepEqual(await w.threadRows(message.messageId), [
		{ mailboxId, uid, isDeleted: false },
	]);
	assert.deepEqual(
		(await w.client.messageLabel.listByMessageId(message.messageId)).map(
			(label) => label.labelId,
		),
		[labelId],
	);
};

const assertNothingSent = ({ w }: Arranged): void => {
	assert.deepEqual(w.imap.commands("MOVE"), []);
	assert.deepEqual(w.imap.commands("EXPUNGE"), []);
};

/** A job from an unknown version. */
const refused = (job: Job): Job => {
	const { schemaVersion: _, ...rest } = job as MessageMoveEvent;
	return rest as Job;
};

for (const kind of KINDS) {
	describe(`a ${kind} whose folder is gone`, () => {
		for (const isRefused of kind === "filing" ? [false] : [false, true]) {
			for (const signIn of [false, true]) {
				const about = [
					isRefused ? "refused" : "accepted",
					...(signIn ? ["while the account must sign in again"] : []),
				].join(", ");
				it(`shows the mail where another program put it, with its category and label (${about})`, async () => {
					const a = await arrange(kind);
					takeAway(a);
					await dropRow(a);
					if (signIn) await setConnection(a, ConnectionState.ReauthRequired);

					await run(a, isRefused ? refused(a.job) : a.job);

					await assertGivenBack(a, kind);
					if (signIn) await setConnection(a, ConnectionState.Authenticated);
					await a.w.sync(a.archive.mailboxId);
					await assertShownIn(a, a.archive);
					assertNothingSent(a);
				});
			}
		}

		it("shows the mail of a folder that was renamed, and the mail around it", async () => {
			const a = await arrange(kind);
			for (const name of ["one", "two", "three"]) {
				a.w.imap.deliver("Projects", mail(`<${name}@example.com>`));
			}
			a.w.imap.renameFolder("Projects", "Work");
			await syncFolders(a);

			await assertGivenBack(a, kind);
			const work = await pathNow(a, "Work");
			await a.w.sync(work.mailboxId);

			await assertShownIn(a, work);
			assert.equal(
				(await a.w.client.message.listAllByMailbox(work.mailboxId)).length,
				4,
			);
			assertNothingSent(a);
		});

		it("shows the mail when its job ended before the folder sync", async () => {
			const a = await arrange(kind);
			takeAway(a);
			for (const attempt of [1, 2, 3]) {
				await run(a, a.job, attempt).catch(() => {});
			}

			await syncFolders(a);

			await assertGivenBack(a, kind);
			await a.w.sync(a.archive.mailboxId);
			await assertShownIn(a, a.archive);
			assertNothingSent(a);
		});

		it("shows the mail when the folder only stays for its subfolders", async () => {
			const a = await arrange(kind);
			await setConnection(a, ConnectionState.ReauthRequired);
			await run(a, a.job);
			await setConnection(a, ConnectionState.Authenticated);
			takeAway(a);
			a.w.imap.addFolder("Projects", { attributes: ["\\Noselect"] });

			await syncFolders(a);

			await assertGivenBack(a, kind);
			await a.w.sync(a.archive.mailboxId);
			await assertShownIn(a, a.archive);
			assertNothingSent(a);
		});

		it("changes nothing when it runs a second time", async () => {
			const a = await arrange(kind);
			takeAway(a);
			await dropRow(a);
			await run(a, a.job);
			await a.w.sync(a.archive.mailboxId);

			await run(a, a.job, 2);

			await assertShownIn(a, a.archive);
			assertNothingSent(a);
		});
	});
}

for (const kind of KINDS.filter((other) => other !== "permanent delete")) {
	it(`shows a ${kind} that did land in its new folder`, async () => {
		const a = await arrange(kind);
		assert.ok(a.destination);
		a.w.imap.deliver(a.destination.fullPath, mail(a.message.messageIdHeader));
		a.w.imap.removeFolder("Projects");
		await dropRow(a);
		// A sync of the new folder that came before the job.
		await a.w.sync(a.destination.mailboxId);

		await run(a, a.job, 2);
		assert.ok(
			a.w
				.queued()
				.some(
					({ type, mailboxId }) =>
						type === "SYNC_MESSAGES" && mailboxId === a.destination?.mailboxId,
				),
		);
		await a.w.sync(a.destination.mailboxId);

		await assertShownIn(a, a.destination);
	});

	it(`finds a ${kind} from before the update that has no job left`, async () => {
		const a = await arrange(kind);
		takeAway(a);
		await dropRow(a);
		const jobs: Job[] = [];

		await redriveStrandedPlacements(
			{
				client: a.w.client,
				emit: async (event) => {
					jobs.push({ ...event, eventId: "again", timestamp: 0 } as Job);
				},
				log: a.w.log,
			},
			a.w.account,
			Date.now() + STRANDED_PLACEMENT_AFTER_MILLIS + 60_000,
		);
		assert.deepEqual(
			jobs.map(({ type }) => type),
			[a.job.type],
		);
		await run(a, jobs[0] as Job);

		await assertGivenBack(a, kind);
	});
}

describe("a permanent delete whose folder is gone", () => {
	it("gives the mail back when an earlier attempt had begun to erase it", async () => {
		const a = await arrange("permanent delete");
		a.w.imap.failNext.EXPUNGE = new Error("Connection reset");
		await assert.rejects(run(a, a.job), /Connection reset/);
		a.w.imap.renameFolder("Projects", "Work");

		await run(a, a.job, 3);
		await syncFolders(a);
		const work = await pathNow(a, "Work");
		await a.w.sync(work.mailboxId);

		await assertShownIn(a, work);
	});

	it("gives the mail back when its folder was renumbered first", async () => {
		const a = await arrange("permanent delete");
		a.w.imap.empty("Projects");
		a.w.imap.setUidValidity("Projects", 2);
		a.w.imap.deliver("Projects", mail(a.message.messageIdHeader));
		await a.w.sync(a.projects.mailboxId);
		await a.w.sync(a.projects.mailboxId);
		assert.notEqual((await a.w.row(a.message.messageId))?.uid, a.message.uid);
		a.w.imap.renameFolder("Projects", "Work");
		await dropRow(a);
		await syncFolders(a);

		await run(a, a.job);
		const work = await pathNow(a, "Work");
		await a.w.sync(work.mailboxId);

		await assertShownIn(a, work);
	});

	it("shows the mail of a folder that was renamed before the update", async () => {
		const a = await arrange("permanent delete");
		a.w.imap.renameFolder("Projects", "Work");
		await dropRow(a);

		await syncFolders(a);
		const work = await pathNow(a, "Work");
		await a.w.sync(work.mailboxId);

		await assertShownIn(a, work);
		assertNothingSent(a);
	});

	it("shows a refused mail again that was hidden", async () => {
		const a = await arrange("permanent delete");
		await a.w.client.threadMessage.deleteMany(
			await a.w.client.threadMessage.findAllByMessageId(
				a.w.account.accountConfigId,
				a.message.messageId,
			),
		);
		takeAway(a);
		await dropRow(a);

		await run(a, refused(a.job));
		await a.w.sync(a.archive.mailboxId);

		await assertShownIn(a, a.archive);
	});
});
