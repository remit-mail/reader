import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { RemitClient } from "@remit/backend/client";
import {
	buildOrganizeMatchDeps,
	type OrganizeMatchDeps,
	previewOrganizeFor,
} from "@remit/backend/organize";
import {
	type AccountItem,
	type CreateOrganizeJobRequestInput,
	type FilterClauses,
	type FilterItem,
	filterRuleFromClauses,
	type MailboxItem,
} from "@remit/data-ports";
import { composeSettingName } from "@remit/data-ports/account-settings";
import { NotFoundError } from "@remit/data-ports/errors";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import {
	createSqliteRepositories,
	type DrizzleThreadMessageRepository,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
} from "@remit/drizzle-service";
import {
	createShippedSqliteDb,
	savingMail,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import { noopLogger } from "@remit/logger";
import {
	FlagPushService,
	FlagQueueService,
	type MoveMails,
} from "@remit/mailbox-service";
import {
	moverFor,
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
} from "@remit/mailbox-service/test-helpers/test-store";
import type { OrganizeJobEvent } from "../events.js";
import { processOrganizeJob } from "./organize-job.js";

interface Update {
	state: string;
	errorMessage?: string;
	matchedCount?: number;
	appliedCount?: number;
	failedCount?: number;
}

const event: OrganizeJobEvent = {
	type: "OrganizeJob",
	accountConfigId: "cfg-1",
	organizeJobId: "job-1",
};

const jobClient = (
	updates: Update[],
	literalClauses: FilterClauses["literalClauses"],
): RemitClient =>
	({
		organizeJobRequest: {
			get: async () => ({
				organizeJobId: "job-1",
				accountConfigId: "cfg-1",
				state: "Pending",
				filterId: "None",
				matchOperator: "And",
				literalClauses,
				rule: filterRuleFromClauses({ matchOperator: "And", literalClauses }),
				actionLabelId: "lbl-1",
				actionMailboxId: "None",
				sourceMailboxId: "mbx-inbox",
				sentAfter: "None",
				sentBefore: "None",
				createdAt: 0,
				nextPosition: "",
			}),
			update: async (_id: string, patch: Update) => {
				updates.push(patch);
				return patch;
			},
		},
	}) as unknown as RemitClient;

/**
 * Matcher deps whose corpus read is a landmine: reaching it at all means the
 * predicate was not refused up front.
 */
const explodingMatchDeps = (): OrganizeMatchDeps =>
	({
		listAccountFilterMessages: async () => {
			throw new Error("SQLITE_BUSY");
		},
	}) as OrganizeMatchDeps;

describe("processOrganizeJob (reader #463)", () => {
	it("fails the job on a refused rule and acknowledges the record", async () => {
		const updates: Update[] = [];

		await processOrganizeJob(event, noopLogger, {
			client: jobClient(updates, [{ field: "HasWords", value: "invoice" }]),
			matchDeps: explodingMatchDeps(),
		});

		assert.deepEqual(
			updates.map((u) => u.state),
			["Running", "Failed"],
		);
		assert.match(String(updates[1]?.errorMessage), /HasWords/);
	});

	it("fails the job on any other failure, and doesn't run it again", async () => {
		const updates: Update[] = [];

		await processOrganizeJob(event, noopLogger, {
			client: jobClient(updates, [{ field: "Subject", value: "reservation" }]),
			matchDeps: explodingMatchDeps(),
		});

		assert.deepEqual(
			updates.map((u) => u.state),
			["Running", "Failed"],
		);
		assert.equal(updates[1]?.errorMessage, "SQLITE_BUSY");
	});
});

interface Move {
	messageId: string;
	destinationMailboxId: string;
}

const CONFIG = "cfg-1";
const INBOX = "mbx-inbox";
const ARCHIVE = "mbx-archive";

const standingFilter = (over: Partial<FilterItem> = {}): FilterItem => ({
	filterId: "flt-1",
	accountConfigId: CONFIG,
	name: "Invoices",
	scope: "Standing",
	state: "Active",
	disabledReason: "None",
	ruleChangedAt: 1,
	actionChangedAt: 1,
	priority: 0,
	stop: false,
	rule: filterRuleFromClauses({
		matchOperator: "And",
		literalClauses: [{ field: "From", value: "billing@example.com" }],
	}),
	actionLabelId: "None",
	actionMailboxId: "mbx-invoices",
	createdAt: 0,
	updatedAt: 0,
	...over,
});

/**
 * The thread rows live in the shipped SQLite schema, read through the real
 * repository, so the inbox narrowing is the store's own query. One invoice
 * sits in the inbox and one in the archive, both from the filter's sender
 * and both saying "overdue" in their preview.
 */
const seedThreads = async (
	threadMessage: DrizzleThreadMessageRepository,
): Promise<{ inbox: string; archive: string }> => {
	const seed = async (mailboxId: string, uid: number): Promise<string> => {
		const messageId = randomUUID();
		await threadMessage.create({
			accountConfigId: CONFIG,
			threadId: randomUUID(),
			messageId,
			mailboxId,
			referenceOrder: 0,
			internalDate: uid,
			sentDate: uid,
			subject: "Your invoice",
			fromEmail: "billing@example.com",
			fromName: "Billing",
			snippet: "This invoice is overdue",
			isRead: false,
			isDeleted: false,
			hasAttachment: false,
			hasStars: false,
		});
		return messageId;
	};
	return { inbox: await seed(INBOX, 1), archive: await seed(ARCHIVE, 2) };
};

interface World {
	client: RemitClient;
	inbox: string;
	archive: string;
	updates: Update[];
	filterUpdates: Array<{ filterId: string; patch: Record<string, unknown> }>;
	moves: Move[];
	labeled: string[];
	close: () => void;
}

const world = async (filters: FilterItem[]): Promise<World> => {
	const store = createShippedSqliteDb();
	const threadMessage = createSqliteRepositories(
		sharedDatabases(store),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	).threadMessage;
	savingMail(store.db, threadMessage);
	const { inbox, archive } = await seedThreads(threadMessage);
	const updates: Update[] = [];
	const filterUpdates: World["filterUpdates"] = [];
	const labeled: string[] = [];
	const mailboxOf: Record<string, string> = {
		[inbox]: INBOX,
		[archive]: ARCHIVE,
	};
	const moves: Move[] = [];
	const client = {
		moveMails: recordingMoves(moves),
		threadMessage,
		organizeJobRequest: {
			get: async () => ({
				organizeJobId: "job-1",
				accountConfigId: CONFIG,
				state: "Pending",
				filterId: "flt-1",
				matchOperator: "And",
				literalClauses: [],
				actionLabelId: "None",
				actionMailboxId: "None",
				createdAt: Date.now(),
				nextPosition: "",
				matchedCount: 0,
				appliedCount: 0,
				failedCount: 0,
				errorMessage: "",
			}),
			update: async (_id: string, patch: Update) => {
				updates.push(patch);
				return patch;
			},
		},
		filter: {
			get: async (_cfg: string, filterId: string) => {
				const found = filters.find((f) => f.filterId === filterId);
				if (!found) throw new NotFoundError(`Filter not found: ${filterId}`);
				return found;
			},
			refreshExpiry: async (filter: FilterItem) => filter,
			listByAccountAndState: async (_cfg: string, state: string) =>
				filters.filter((f) => f.state === state),
			update: async (
				_cfg: string,
				filterId: string,
				patch: Record<string, unknown>,
			) => {
				filterUpdates.push({ filterId, patch });
				return {};
			},
		},
		account: {
			listMailSourcesByAccountConfig: async () => [{ accountId: "acct-1" }],
			get: async (accountId: string) => ({
				accountId,
				email: accountId === "acct-1" ? "me@example.com" : "me-too@example.com",
			}),
		},
		mailboxSpecialUse: {
			findInboxMailbox: async () => ({ mailboxId: INBOX, fullPath: "INBOX" }),
		},
		message: {
			get: async (messageId: string) => ({
				messageId,
				mailboxId: mailboxOf[messageId],
			}),
			placesOf: async (messageIds: string[]) =>
				messageIds.map((messageId) => ({
					messageId,
					listedIn: mailboxOf[messageId],
				})),
		},
		mailbox: {
			resolveAccountId: async (mailboxId: string) =>
				mailboxId === "mbx-gone"
					? null
					: mailboxId === "mbx-sibling-travel"
						? "acct-2"
						: "acct-1",
			get: async (_accountId: string, mailboxId: string) => ({
				mailboxId,
				fullPath: mailboxId === "mbx-sibling-travel" ? "Travel" : "Invoices",
			}),
		},
		messageLabel: {
			apply: async (input: { messageId: string }) => {
				labeled.push(input.messageId);
				return {};
			},
		},
	} as unknown as RemitClient;
	return {
		client,
		inbox,
		archive,
		updates,
		filterUpdates,
		moves,
		labeled,
		close: store.close,
	};
};

const recordingMoves =
	(moves: Move[]): MoveMails =>
	async (_accountId, messageIds, { to, from = "" }) => {
		for (const messageId of messageIds) {
			moves.push({ messageId, destinationMailboxId: to });
		}
		return messageIds.map((messageId) => ({ messageId, threadId: "", from }));
	};

const runFilterJob = (w: World) =>
	processOrganizeJob(event, noopLogger, {
		client: w.client,
		matchDeps: buildOrganizeMatchDeps(w.client),
	});

describe("processOrganizeJob for a filter job (#1354)", () => {
	let current: World | undefined;
	afterEach(() => current?.close());

	it("moves the pre-existing matching inbox message and leaves the archive alone", async () => {
		current = await world([standingFilter()]);

		await runFilterJob(current);

		assert.deepEqual(current.moves, [
			{ messageId: current.inbox, destinationMailboxId: "mbx-invoices" },
		]);
		const done = current.updates.at(-1);
		assert.equal(done?.state, "Complete");
		assert.equal(done?.matchedCount, 1);
		assert.equal(done?.appliedCount, 1);
	});

	it("matches a free-text rule from search on the stored preview", async () => {
		current = await world([
			standingFilter({
				rule: filterRuleFromClauses({
					matchOperator: "And",
					literalClauses: [{ field: "HasWords", value: "overdue" }],
				}),
			}),
		]);

		await runFilterJob(current);

		assert.deepEqual(current.moves, [
			{ messageId: current.inbox, destinationMailboxId: "mbx-invoices" },
		]);
		assert.equal(current.updates.at(-1)?.state, "Complete");
	});

	it("leaves the move to a newer filter that also matches, and still labels", async () => {
		current = await world([
			standingFilter({ actionLabelId: "lbl-bills" }),
			standingFilter({
				filterId: "flt-2",
				name: "Receipts",
				actionChangedAt: 2,
				actionMailboxId: "mbx-receipts",
			}),
		]);

		await runFilterJob(current);

		assert.deepEqual(current.moves, []);
		assert.deepEqual(current.labeled, [current.inbox]);
		assert.equal(current.updates.at(-1)?.state, "Complete");
	});

	it("skips another account's mail, as if the filter had not matched", async () => {
		current = await world([
			standingFilter({
				actionLabelId: "lbl-trips",
				actionMailboxId: "mbx-sibling-travel",
			}),
		]);

		await runFilterJob(current);

		assert.deepEqual(current.moves, []);
		assert.deepEqual(current.labeled, []);
		assert.deepEqual(current.filterUpdates, []);
		const done = current.updates.at(-1);
		assert.equal(done?.state, "Complete");
		assert.equal(done?.appliedCount, 0);
		assert.equal(done?.failedCount, 0);
	});

	it("turns the filter off and fails the job when no account holds its folder", async () => {
		current = await world([standingFilter({ actionMailboxId: "mbx-gone" })]);

		await runFilterJob(current);

		assert.deepEqual(current.moves, []);
		assert.deepEqual(current.filterUpdates, [
			{
				filterId: "flt-1",
				patch: { state: "Disabled", disabledReason: "FolderMissing" },
			},
		]);
		const done = current.updates.at(-1);
		assert.equal(done?.state, "Failed");
		assert.match(String(done?.errorMessage), /no longer exists/);
	});

	it("fails the job without a retry when the filter is turned off", async () => {
		current = await world([
			standingFilter({ state: "Disabled", disabledReason: "UserDisabled" }),
		]);

		await runFilterJob(current);

		assert.deepEqual(current.moves, []);
		assert.equal(current.updates.at(-1)?.state, "Failed");
		assert.match(String(current.updates.at(-1)?.errorMessage), /turned off/);
	});

	it("fails the job without a retry when the filter was deleted", async () => {
		current = await world([]);

		await runFilterJob(current);

		assert.equal(current.updates.at(-1)?.state, "Failed");
		assert.match(String(current.updates.at(-1)?.errorMessage), /deleted/);
	});
});

describe("processOrganizeJob for a source-folder job", () => {
	let close: (() => void) | undefined;
	afterEach(() => close?.());

	const OLD = Date.parse("2026-01-10T09:00:00+01:00");
	const RECENT = Date.parse("2026-10-10T09:00:00+02:00");

	const runSourceFolderJob = async (
		range: Pick<CreateOrganizeJobRequestInput, "sentAfter" | "sentBefore">,
	) => {
		const store = createShippedSqliteDb();
		close = store.close;
		const repos = createSqliteRepositories(
			sharedDatabases(store),
			NODE_SQLITE_LIMITS,
			messageObjectsInMemory(),
		);
		const config = await repos.accountConfig.create({
			userId: "user-1",
			name: "Me",
		});
		const accountConfigId = config.accountConfigId;
		const account = await repos.account.create({
			accountConfigId,
			username: "me@example.com",
			email: "me@example.com",
			authType: "password",
			passwordHash: '{"ciphertext":"x"}',
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: "authenticated",
		});
		const folder = async (fullPath: string): Promise<string> => {
			const created = await repos.mailbox.create({
				accountId: account.accountId,
				namespacePrefix: "",
				hierarchyDelimiter: "/",
				fullPath,
				uidValidity: 7,
				uidNext: 1,
				highestModseq: "0",
				messageCount: 0,
				unseenCount: 0,
				deletedCount: 0,
				totalSize: 0,
				lastSyncUid: 0,
				highWaterMarkUid: 0,
				lastMessageSyncAt: 0,
				statusRefused: false,
			});
			assert.equal(created.outcome, "Created");
			return created.mailbox.mailboxId;
		};
		const source = await folder("Promoties");
		const target = await folder("remit/Promotions");
		for (const [uid, sentDate] of [
			[1, OLD],
			[2, RECENT],
		]) {
			const message = await repos.message.create({
				messageId: randomUUID(),
				mailboxId: source,
				uid,
				sequenceNumber: uid,
				rfc822Size: 100,
				internalDate: uid,
				status: "active",
			});
			await repos.threadMessage.create({
				accountConfigId,
				threadId: message.messageId,
				messageId: message.messageId,
				mailboxId: source,
				referenceOrder: 0,
				internalDate: uid,
				sentDate,
				subject: `Offer ${uid}`,
				isRead: false,
				isDeleted: false,
				hasAttachment: false,
				hasStars: false,
			});
		}
		const job = await repos.organizeJobRequest.create({
			accountConfigId,
			userId: "user-1",
			filterId: "None",
			rule: filterRuleFromClauses({ matchOperator: "And", literalClauses: [] }),
			actionLabelId: "None",
			actionMailboxId: target,
			sourceMailboxId: source,
			startPosition: "",
			...range,
			ttl: 0,
		});
		const client = {
			...repos,
			moveMails: moverFor(repos),
		} as unknown as RemitClient;

		await processOrganizeJob(
			{
				type: "OrganizeJob",
				accountConfigId,
				organizeJobId: job.organizeJobId,
			},
			noopLogger,
			{ client },
		);

		const inFolder = async (mailboxId: string) =>
			(
				await repos.threadMessage.listByMailbox(accountConfigId, mailboxId, {
					excludeDeleted: true,
				})
			).items.length;
		const done = await repos.organizeJobRequest.get(job.organizeJobId);
		return {
			inSource: await inFolder(source),
			inTarget: await inFolder(target),
			state: done.state,
			appliedCount: done.appliedCount,
		};
	};

	it("moves every message out of the source folder into the target", async () => {
		assert.deepEqual(
			await runSourceFolderJob({ sentAfter: "None", sentBefore: "None" }),
			{ inSource: 0, inTarget: 2, state: "Complete", appliedCount: 2 },
		);
	});

	it("moves only the messages dated before the job's cutoff", async () => {
		assert.deepEqual(
			await runSourceFolderJob({
				sentAfter: "None",
				sentBefore: "2026-08-13T00:00:00+02:00",
			}),
			{ inSource: 1, inTarget: 1, state: "Complete", appliedCount: 1 },
		);
	});
});

const SHOP = "shop@example.com";
type OrganizeInput = Parameters<typeof previewOrganizeFor>[3];

const FROM_SHOP: OrganizeInput = {
	matchOperator: "And",
	literalClauses: [{ field: "From", value: SHOP }],
	actionLabelId: "None",
	actionMailboxId: "None",
};

describe("an organize job over more than one page", () => {
	const PAGE = 2;
	let store: Store;
	let account: AccountItem;
	let inbox: MailboxItem;
	let trash: MailboxItem;
	let queue: RecordingQueue;
	let client: RemitClient;
	let uid: number;

	const seedMail = async (
		folder: MailboxItem,
		from = SHOP,
		owner = account,
		sentDate?: number,
	): Promise<string> => {
		uid += 1;
		const { message } = await seedMessage(store, owner, folder, uid, {
			threadMessage: { fromEmail: from, sentDate: sentDate ?? uid },
		});
		return message.messageId;
	};

	beforeEach(async () => {
		uid = 0;
		store = await openStore();
		account = await seedAccount(store);
		inbox = await seedMailbox(store, account, "INBOX");
		trash = await seedMailbox(store, account, "Trash", {
			specialUse: "Trash",
		});
		queue = recordingQueue();
		client = {
			...store,
			queues: { sync: queue.fifo, accountFanout: queue },
			moveMails: moverFor(store, queue),
			flagQueue: new FlagQueueService({
				messageFlagService: store.messageFlag,
				threadMessageService: store.threadMessage,
				markerService: store.flagPush,
				flagPushService: new FlagPushService({
					markerService: store.flagPush,
					queue: queue.fifo,
				}),
			}),
		} as unknown as RemitClient;
	});
	afterEach(() => store.close());

	const listedIn = async (folder: MailboxItem): Promise<number> =>
		(
			await store.threadMessage.listByMailbox(
				account.accountConfigId,
				folder.mailboxId,
				{ excludeDeleted: true },
			)
		).items.length;

	const preview = (input: OrganizeInput) =>
		previewOrganizeFor(
			client,
			account.accountConfigId,
			account.accountId,
			input,
		);

	const start = async (
		over: Partial<CreateOrganizeJobRequestInput>,
	): Promise<OrganizeJobEvent> => {
		const { accountConfigId } = account;
		const { organizeJobId } = await store.organizeJobRequest.create({
			accountConfigId,
			userId: "user-1",
			filterId: "None",
			rule: filterRuleFromClauses(FROM_SHOP),
			actionLabelId: "None",
			actionMailboxId: "None",
			sourceMailboxId: "None",
			sentAfter: "None",
			sentBefore: "None",
			startPosition: "",
			ttl: 0,
			...over,
		});
		return { type: "OrganizeJob", accountConfigId, organizeJobId };
	};

	const run = async (page: OrganizeJobEvent) => {
		await processOrganizeJob(page, noopLogger, { client, pageSize: PAGE });
		return store.organizeJobRequest.get(page.organizeJobId);
	};

	/** The next page, and what waits before it. */
	const takeNext = () => {
		const waiting = queue.sent.splice(0).map(({ body }) => body);
		const at = waiting.findIndex(({ type }) => type === "ORGANIZE_NEXT");
		return {
			before: waiting.slice(0, at).map(({ type }) => type),
			page: waiting[at]?.job as OrganizeJobEvent | undefined,
		};
	};

	const runAll = async (first: OrganizeJobEvent) => {
		let job = await run(first);
		for (let { page } = takeNext(); page; { page } = takeNext()) {
			job = await run(page);
		}
		return job;
	};

	it("deletes exactly the mail that was counted", async () => {
		const other = await store.account.create({
			accountConfigId: account.accountConfigId,
			username: "other@example.com",
			email: "other@example.com",
			authType: "password",
			passwordHash: '{"ciphertext":"x"}',
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: "authenticated",
		});
		const otherInbox = await seedMailbox(store, other, "INBOX");
		for (let mail = 0; mail < 5; mail += 1) await seedMail(inbox);
		await seedMail(inbox, "friend@example.com");
		await seedMail(trash);
		await seedMail(otherInbox, SHOP, other);

		const { matchedCount, startPosition } = await preview({
			...FROM_SHOP,
			actionMailboxId: "\\Trash",
		});
		assert.equal(matchedCount, 5);
		await new Promise((later) => setTimeout(later, 2));
		await seedMail(inbox);
		const first = await start({
			actionMailboxId: trash.mailboxId,
			startPosition,
		});
		await run(first);
		await seedMail(inbox, SHOP, account, 0);
		const { page } = takeNext();
		assert.ok(page);
		const job = await runAll(page);

		assert.equal(job.state, "Complete");
		assert.equal(job.matchedCount, 5);
		assert.equal(job.appliedCount, 5);
		assert.equal(
			await listedIn(inbox),
			3,
			"a friend's mail, a late one, and a late one with an older date",
		);
		assert.equal(await listedIn(trash), 6);
		assert.equal(await listedIn(otherInbox), 1);
	});

	it("marks every matching mail as read", async () => {
		for (let mail = 0; mail < 3; mail += 1) await seedMail(inbox);
		const { startPosition } = await preview(FROM_SHOP);

		await run(await start({ actionLabelId: "\\Seen", startPosition }));
		const { before, page } = takeNext();
		assert.deepEqual(before, ["FLAG_PUSH", "FLAG_PUSH"]);
		assert.ok(page);
		const job = await runAll(page);

		assert.equal(job.state, "Complete");
		const { items } = await store.threadMessage.listByMailbox(
			account.accountConfigId,
			inbox.mailboxId,
		);
		assert.deepEqual(
			items.map(({ isRead }) => isRead),
			[true, true, true],
		);
	});

	const movingInbox = async (): Promise<OrganizeJobEvent> => {
		for (let mail = 0; mail < 5; mail += 1) await seedMail(inbox);
		return start({
			actionMailboxId: trash.mailboxId,
			sourceMailboxId: inbox.mailboxId,
		});
	};

	it("lets the mail server finish a page before the next one", async () => {
		await run(await movingInbox());

		assert.deepEqual(takeNext().before, ["MOVE_MAIL", "MOVE_MAIL"]);
	});

	const stamp = (name: "LastChangeRefusedAt" | "LastChangeUndoneAt") =>
		store.accountSetting.upsertOfAccount(account, {
			accountConfigId: account.accountConfigId,
			name: composeSettingName(name, account.accountId),
			value: { kind: "Number", value: Date.now() },
		});

	it("goes on when another program took a mail away", async () => {
		await run(await movingInbox());
		await stamp("LastChangeUndoneAt");

		const { page } = takeNext();
		assert.ok(page);
		const job = await runAll(page);

		assert.equal(job.state, "Complete");
		assert.equal(await listedIn(inbox), 0);
	});

	it("starts no next page once the person stopped it between two pages", async () => {
		const first = await movingInbox();
		await run(first);
		await store.organizeJobRequest.stop(first.organizeJobId);

		const { page } = takeNext();
		assert.ok(page);
		const job = await run(page);

		assert.equal(job.state, "Stopped");
		assert.equal(job.appliedCount, PAGE);
		assert.equal(await listedIn(inbox), 3);
		assert.equal(takeNext().page, undefined);
	});

	it("ends the page that it is at when the person stops it, and sends no next one", async () => {
		const first = await movingInbox();
		const { moveMails } = client;
		client.moveMails = async (...move) => {
			const { state } = await store.organizeJobRequest.stop(
				first.organizeJobId,
			);
			assert.equal(state, "Stopping");
			return moveMails(...move);
		};

		const job = await run(first);

		assert.equal(job.state, "Stopped");
		assert.equal(job.appliedCount, PAGE);
		assert.equal(takeNext().page, undefined);
	});

	it("stops when the mail server refused a change of an earlier page", async () => {
		await run(await movingInbox());
		await stamp("LastChangeRefusedAt");

		const { page } = takeNext();
		assert.ok(page);
		const job = await run(page);

		assert.equal(job.state, "Failed");
		assert.match(job.errorMessage, /What was done stays done/);
		assert.equal(job.appliedCount, PAGE);
		assert.equal(await listedIn(inbox), 3);
		assert.equal(takeNext().page, undefined);
	});

	it("ends when a page comes back that never sent the next one", async () => {
		const first = await movingInbox();
		await run(first);

		const job = await run(first);

		assert.equal(job.state, "Failed");
		assert.equal(await listedIn(inbox), 3);
	});
});
