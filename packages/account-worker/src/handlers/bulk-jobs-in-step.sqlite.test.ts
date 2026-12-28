import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { RemitClient } from "@remit/backend/client";
import { buildOrganizeMatchDeps } from "@remit/backend/organize";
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
} from "@remit/drizzle-service";
import { openSqlite } from "@remit/drizzle-service/sqlite";
import { applyShippedMigrations } from "@remit/drizzle-service/test-sqlite";
import { noopLogger } from "@remit/logger";
import { backApplyNeverSpam } from "@remit/mailbox-service";
import {
	moverFor,
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
} from "@remit/mailbox-service/test-helpers/test-store";
import {
	openRemoteStores,
	type RemoteStores,
} from "../test-helpers/remote-stores.js";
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
	client: RemitClient<"sync">;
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
	const stores = composeSqliteRepositories(
		remote.stores,
		messageObjectsInMemory(),
	);
	const fifo: RecordingQueue["fifo"] = {
		kind: "Fifo",
		send: (message) => answered(() => queue.fifo.send(message)),
		sendBatch: (messages) => answered(() => queue.fifo.sendBatch(messages)),
	};
	const client = {
		...stores,
		queues: { sync: fifo },
		moveMails: moverFor(stores, { fifo }),
	} as unknown as RemitClient<"sync">;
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
			moveMails: client.moveMails,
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

const copyOf = (seeded: Seeded): Seeded => {
	const file = newFile();
	copyFileSync(seeded.file, file);
	return { ...seeded, file };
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
	it("a label takes fewer than 50", async () => {
		const { calls } = await callsOf(inbox, organize("label"));
		assert.ok(calls < 50, `${calls} calls`);
	});
});
