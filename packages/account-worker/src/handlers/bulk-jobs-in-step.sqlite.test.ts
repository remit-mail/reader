import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { RemitClient } from "@remit/backend/client";
import { buildOrganizeMatchDeps } from "@remit/backend/organize";
import { backApplySenderCategory } from "@remit/backend/sender-category";
import {
	type AccountItem,
	filterRuleFromClauses,
	type MailboxItem,
} from "@remit/data-ports";
import { deriveAddressId } from "@remit/data-ports/id";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import { FilterScope } from "@remit/domain-enums";
import {
	composeSqliteRepositories,
	messageObjectsInMemory,
	runDrizzleCascadeDelete,
} from "@remit/drizzle-service";
import { openSqlite } from "@remit/drizzle-service/sqlite";
import {
	openRemoteStores,
	type RemoteStores,
} from "@remit/drizzle-service/test-remote-stores";
import { applyShippedMigrations } from "@remit/drizzle-service/test-sqlite";
import { noopLogger } from "@remit/logger";
import {
	backApplyNeverSpam,
	PlacementMoveService,
} from "@remit/mailbox-service";
import {
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
} from "@remit/mailbox-service/test-helpers/test-store";
import { cascadeServicesOf } from "../cascade.js";
import type { DeletionCapabilities } from "../deletion-port.js";
import { processAccountDataPurgeFinalize } from "./account-purge-finalize.js";
import { processOrganizeJob } from "./organize-job.js";

const SENDER = "friend@example.com";
const LABEL = "label-1";
const RULE = filterRuleFromClauses({
	matchOperator: "And",
	literalClauses: [{ field: "From", value: SENDER }],
});

let directory: string;
let files = 0;
before(() => {
	directory = mkdtempSync(join(tmpdir(), "bulk-jobs-"));
});
after(() => rmSync(directory, { recursive: true, force: true }));

const newFile = (): string => join(directory, `${++files}.sqlite`);

const openLocal = (file: string): Promise<Store> =>
	openStore({ app: file, mail: file, search: file });

interface Seeded {
	file: string;
	account: AccountItem;
	inbox: MailboxItem;
	junk: MailboxItem;
	target: MailboxItem;
	mails: string[];
	jobs: { move: string; label: string; filter: string };
}

/** Mails of one sender in the inbox, or in Junk, and the jobs to run over them. */
const seed = async (
	count: number,
	place: "INBOX" | "Junk",
): Promise<Seeded> => {
	const file = newFile();
	const migrating = openSqlite({ filename: file, mode: "create" });
	applyShippedMigrations(migrating);
	migrating.close();
	const store = await openLocal(file);
	const account = await seedAccount(store, { accountConfigId: "cfg-1" });
	const { accountConfigId } = account;
	const inbox = await seedMailbox(store, account, "INBOX");
	const junk = await seedMailbox(store, account, "Junk", {
		specialUse: "Junk",
	});
	const target = await seedMailbox(store, account, "Receipts");
	const mails: string[] = [];
	for (let uid = 1; uid <= count; uid += 1) {
		const messageId = `mail-${uid}`;
		mails.push(messageId);
		await seedMessage(store, account, place === "Junk" ? junk : inbox, uid, {
			message: { messageId },
			threadMessage: { fromEmail: SENDER },
		});
		await store.address.createEnvelopeAddress({
			messageId,
			addressId: deriveAddressId(accountConfigId, SENDER),
			normalizedEmail: SENDER,
			addressRole: "from",
			addressOrder: 0,
		});
	}
	const jobOf = async (
		actionLabelId: string,
		actionMailboxId: string,
		filterId = "None",
	) =>
		(
			await store.organizeJobRequest.create({
				accountConfigId,
				userId: "user-1",
				rule: RULE,
				actionLabelId,
				actionMailboxId,
				filterId,
				sourceMailboxId: filterId === "None" ? inbox.mailboxId : "None",
				sentAfter: "None",
				sentBefore: "None",
				startPosition: "",
				ttl: 0,
			})
		).organizeJobId;
	const { filterId } = await store.filter.create({
		accountConfigId,
		name: "From a friend",
		scope: FilterScope.Standing,
		rule: RULE,
		actionLabelId: LABEL,
		actionMailboxId: target.mailboxId,
	});
	const jobs = {
		move: await jobOf("None", target.mailboxId),
		label: await jobOf(LABEL, "None"),
		filter: await jobOf(LABEL, target.mailboxId, filterId),
	};
	await store.address.upsertAddress({
		addressId: deriveAddressId(accountConfigId, SENDER),
		accountConfigId,
		displayName: "",
		localPart: "friend",
		domain: "example.com",
		normalizedEmail: SENDER,
		normalizedCompound: SENDER,
		flags: { neverSpam: { value: true, setAt: 1, setBy: "user-1" } },
	});
	await store.close();
	return { file, account, inbox, junk, target, mails, jobs };
};

interface Host {
	remote: RemoteStores;
	queue: RecordingQueue;
	client: RemitClient<"messageManagement">;
}

/** A job's side of the databases, and a queue that answers unevenly too. */
const hostOver = (file: string, queue = recordingQueue()): Host => {
	const remote = openRemoteStores(file);
	const answered = async <T>(send: () => Promise<T>): Promise<T> => {
		await remote.step();
		const answer = await send();
		await remote.unevenWait();
		return answer;
	};
	const client = {
		...composeSqliteRepositories(remote.stores, messageObjectsInMemory()),
		queues: {
			messageManagement: {
				kind: queue.kind,
				send: (message) => answered(() => queue.send(message)),
				sendBatch: (messages) => answered(() => queue.sendBatch(messages)),
			} satisfies RemitClient<"messageManagement">["queues"]["messageManagement"],
		},
	} as unknown as RemitClient<"messageManagement">;
	return { remote, queue, client };
};

type Job = (host: Host, seeded: Seeded) => Promise<unknown>;

const organize =
	(kind: keyof Seeded["jobs"], gone: readonly string[] = []): Job =>
	({ client }, { file, account, jobs }) => {
		const matchDeps = buildOrganizeMatchDeps(client);
		return processOrganizeJob(
			{
				type: "OrganizeJob",
				accountConfigId: account.accountConfigId,
				organizeJobId: jobs[kind],
			},
			noopLogger,
			{
				client,
				matchDeps: {
					...matchDeps,
					// The mails that are gone by the time the job gets to them.
					listAccountFilterMessages: async (...query) => {
						const page = await matchDeps.listAccountFilterMessages(...query);
						const store = await openLocal(file);
						for (const messageId of gone)
							await store.message.delete(messageId, "MayReturn");
						await store.close();
						return page;
					},
				},
			},
		);
	};

const outOfSpam: Job = async ({ client }, { account }) => {
	const { accountConfigId } = account;
	const addressId = deriveAddressId(accountConfigId, SENDER);
	return backApplyNeverSpam(
		{
			accountService: client.account,
			addressService: client.address,
			mailboxSpecialUseService: client.mailboxSpecialUse,
			messageService: client.message,
			placementMoveService: new PlacementMoveService({
				messageService: client.message,
				markerService: client.placementMove,
				addressService: client.address,
				mailboxSpecialUseService: client.mailboxSpecialUse,
				mailboxService: client.mailbox,
				queue: client.queues.messageManagement,
			}),
			fanoutQueue: recordingQueue(),
		},
		{
			type: "SenderNeverSpamBackApply",
			accountConfigId,
			addressId,
			normalizedEmail: SENDER,
		},
		1,
	);
};

const category: Job = ({ client }, { account }) =>
	backApplySenderCategory(
		{ client },
		account.accountConfigId,
		SENDER,
		"personal",
	);

const removal: Job = async ({ client, remote }, { file, account, mails }) => {
	const { accountConfigId, accountId } = account;
	const store = await openLocal(file);
	await store.account.markRemoved(accountId, 1);
	const items = await Promise.all(
		mails.map((messageId) =>
			store.threadMessage.getByMessageId(accountConfigId, messageId),
		),
	);
	await store.close();
	await processAccountDataPurgeFinalize(
		{
			type: "FinalizeAccountDataPurge",
			kind: "subtrees",
			accountConfigId,
			accountId,
			items,
		},
		noopLogger,
		{
			services: cascadeServicesOf(client),
			capabilities: {
				cascadeDelete: (entities, log) =>
					runDrizzleCascadeDelete(remote.stores, entities, log),
			} as DeletionCapabilities,
		},
	);
};

const copyOf = (seeded: Seeded): Seeded => {
	const file = newFile();
	copyFileSync(seeded.file, file);
	return { ...seeded, file };
};

/** Where each mail is, and which pushes a run that stopped still owes. */
const look = async ({ file, account, mails }: Seeded) => {
	const store = await openLocal(file);
	const placed = [];
	for (const messageId of mails) {
		const [row] = await store.message.get([messageId]);
		if (!row) continue;
		const listing = await store.threadMessage.getByMessageId(
			account.accountConfigId,
			messageId,
		);
		placed.push({
			messageId,
			mailboxId: row.mailboxId,
			listedIn: listing.mailboxId,
			from: { mailboxId: row.originalMailboxId, uid: row.originalUid },
			labels: (await store.messageLabel.listByMessageId(messageId)).length,
			marker: (await store.placementMove.find(messageId))?.state,
		});
	}
	await store.close();
	return placed;
};

const pushedOn = (queue: RecordingQueue): Set<unknown> =>
	new Set(queue.sent.map(({ body }) => body.messageId));

describe("the calls of a bulk job over 100 mails, while the app database and the queue answer unevenly", () => {
	const gone = ["mail-13", "mail-41", "mail-77"];
	let inbox: Seeded;
	let spam: Seeded;
	before(async () => {
		inbox = await seed(100, "INBOX");
		spam = await seed(100, "Junk");
	});

	const callsOf = async (seeded: Seeded, job: Job) => {
		const run = copyOf(seeded);
		const host = hostOver(run.file);
		await job(host, run);
		host.remote.close();
		return {
			calls: host.remote.mailCalls(),
			pushed: pushedOn(host.queue).size,
		};
	};
	const moves: [string, () => Promise<{ calls: number; pushed: number }>][] = [
		["a move", () => callsOf(inbox, organize("move"))],
		[
			"a label and a move by a filter",
			() => callsOf(inbox, organize("filter")),
		],
		["a sender's mail out of spam", () => callsOf(spam, outOfSpam)],
	];
	for (const [name, run] of moves) {
		it(`${name} takes fewer than 200`, async () => {
			const { calls, pushed } = await run();
			assert.equal(pushed, 100);
			assert.ok(calls < 200, `${calls} calls`);
		});
	}
	for (const kind of ["move", "filter"] as const) {
		it(`stays under 200 when mails of a ${kind} job are gone meanwhile`, async () => {
			const { calls, pushed } = await callsOf(inbox, organize(kind, gone));
			assert.equal(pushed, 97);
			assert.ok(calls < 200, `${calls} calls`);
		});
	}
	const others: [string, Job][] = [
		["a label", organize("label")],
		["a sender's category", category],
		["a batch of a removed mailbox", removal],
	];
	for (const [name, job] of others) {
		it(`${name} takes fewer than 50`, async () => {
			const { calls } = await callsOf(inbox, job);
			assert.ok(calls < 50, `${calls} calls`);
		});
	}
});

describe("a bulk job that moves mail and runs again", () => {
	const MAILS = 12;
	const kinds: [string, "INBOX" | "Junk", Job, number][] = [
		["a move", "INBOX", organize("move"), 0],
		["a label and a move by a filter", "INBOX", organize("filter"), 1],
		["a sender's mail out of spam", "Junk", outOfSpam, 0],
	];

	const assertFinished = async (
		seeded: Seeded,
		place: "INBOX" | "Junk",
		queue: RecordingQueue,
		labels: number,
		when: string,
	): Promise<void> => {
		const [from, to] =
			place === "Junk"
				? [seeded.junk, seeded.inbox]
				: [seeded.inbox, seeded.target];
		assert.deepEqual(
			(await look(seeded)).map(({ marker: _marker, ...placed }) => placed),
			seeded.mails.map((messageId, index) => ({
				messageId,
				mailboxId: to.mailboxId,
				listedIn: to.mailboxId,
				from: { mailboxId: from.mailboxId, uid: index + 1 },
				labels,
			})),
			when,
		);
		assert.deepEqual(pushedOn(queue), new Set(seeded.mails), when);
	};

	for (const [name, place, job, labels] of kinds) {
		it(`finishes ${name} that was cut off at any step`, async () => {
			const seeded = await seed(MAILS, place);
			let ended = false;
			let steps = 0;
			for (; !ended; steps += 1) {
				const when = `cut off after ${steps} steps`;
				const run = copyOf(seeded);
				const queue = recordingQueue();
				const first = hostOver(run.file, queue);
				ended = await Promise.race([
					first.remote.stopAfter(steps).then(() => false),
					job(first, run).then(() => true),
				]);
				first.remote.close();
				const pushed = pushedOn(queue);
				for (const { messageId, marker } of await look(run)) {
					if (marker !== "queued") continue;
					assert.ok(pushed.has(messageId), `${when}: queued without a push`);
				}

				const second = hostOver(run.file, queue);
				await job(second, run);
				second.remote.close();

				await assertFinished(run, place, queue, labels, when);
			}
			assert.ok(steps > 30, `only ${steps} steps`);
		});

		it(`finishes ${name} when the queue refused a batch and a part of the next`, async () => {
			const run = copyOf(await seed(MAILS + 10, place));
			const queue = recordingQueue();
			let batches = 0;
			const refusing: RecordingQueue = {
				...queue,
				sendBatch: async (messages) => {
					batches += 1;
					if (batches === 1) throw new Error("The queue is away");
					const refused = new Set(batches === 2 ? [0, 3] : []);
					await queue.sendBatch(messages.filter((_, at) => !refused.has(at)));
					return { refused };
				},
			};
			const first = hostOver(run.file, refusing);
			await job(first, run).catch((error: unknown) => {
				assert.match(String(error), /The queue is away/);
			});
			first.remote.close();
			const states = (await look(run)).map(({ marker }) => marker);
			assert.equal(states.filter((state) => state === "pending").length, 12);
			assert.equal(states.filter((state) => state === "queued").length, 10);
			assert.equal(pushedOn(queue).size, 10);

			const second = hostOver(run.file, queue);
			await job(second, run);
			second.remote.close();

			await assertFinished(run, place, queue, labels, "after the refusals");
		});
	}
});
