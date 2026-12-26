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
						for (const messageId of gone) await store.message.delete(messageId);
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

const measure = async (name: string, seeded: Seeded, job: Job) => {
	const file = newFile();
	copyFileSync(seeded.file, file);
	const host = hostOver(file);
	const result = await job(host, { ...seeded, file }).catch((e) => e);
	console.log(name, host.remote.mailCalls(), host.queue.sent.length, result);
	host.remote.close();
};

it("measure", async () => {
	const inbox = await seed(100, "INBOX");
	const spam = await seed(100, "Junk");
	const gone = ["mail-13", "mail-41", "mail-77"];
	await measure("move", inbox, organize("move"));
	await measure("move, 3 gone", inbox, organize("move", gone));
	await measure("label", inbox, organize("label"));
	await measure("label, 3 gone", inbox, organize("label", gone));
	await measure("filter", inbox, organize("filter"));
	await measure("filter, 3 gone", inbox, organize("filter", gone));
	await measure("category", inbox, category);
	await measure("out of spam", spam, outOfSpam);
	await measure("removal", inbox, removal);
});
