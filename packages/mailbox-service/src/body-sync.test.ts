import assert from "node:assert/strict";
import {
	afterEach,
	beforeEach,
	describe,
	it,
	type TestContext,
} from "node:test";
import {
	DEFAULT_CALENDAR_URL_SEGMENT,
	provisionDefaultCalendar,
} from "@remit/calendar-service";
import { storeEvent } from "@remit/calendar-service/memory-store";
import {
	type AccountItem,
	type AddressFlags,
	FILTER_NO_ACTION,
	filterRuleFromClauses,
	type MailboxItem,
	type MessageItem,
	type UpdateMessageInput,
} from "@remit/data-ports";
import {
	MessageGoneFromServerError,
	MessagePlacementUnsettledError,
} from "@remit/data-ports/errors";
import { deriveAddressId } from "@remit/data-ports/id";
import {
	CalendarInviteMethod,
	CalendarSource,
	CalendarSuggestionState,
	FilterClauseField,
	FilterMatchOperator,
	FilterScope,
	MessageCategory,
	MessageClassificationState,
} from "@remit/domain-enums";
import { computeChecksum, type StorageService } from "@remit/storage-service";
import {
	type BodySyncFolder,
	BodySyncService,
	TEXT_IS_LATE_AFTER_MS,
} from "./body-sync.js";
import { contentHashOf } from "./content-hash.js";
import { FlagPushService } from "./flag-push.js";
import { FlagQueueService } from "./flag-queue.js";
import { guardConnectionCursor } from "./mailbox-cursor.js";
import { PlacementMoveService } from "./placement-move.js";
import { QuarantineService } from "./quarantine.js";
import { SyncWarningService } from "./sync-warning.js";
import { eml, FakeImapServer } from "./test-helpers/fake-imap.js";
import {
	messageAtUid,
	openStore,
	type RecordingQueue,
	recordingQueue,
	type Store,
	seedAccount,
	seedMailbox,
	silentLog,
	spamConfigFor,
	syncFolder,
} from "./test-helpers/test-store.js";
import {
	type IImapConnection,
	MailConnectionError,
	MailCutOffError,
} from "./types.js";

const LINKEDIN = eml(
	{
		From: "LinkedIn <messages-noreply@linkedin.com>",
		Subject: "You have a new invitation",
		"List-Id": "LinkedIn Invitations <invitations.linkedin.com>",
		"List-Unsubscribe": "<https://www.linkedin.com/e/unsub>",
	},
	"invitation body text",
);

const PERSONAL = eml(
	{ From: "Alex <alex@example.com>", Subject: "Dinner Friday?" },
	"Are you free Friday night?",
);

const DEMOTE = eml({
	From: "Support <support@evil-mimic.example>",
	Subject: "Verify your account",
	"Authentication-Results":
		"mx.example.com; dkim=pass header.d=relay.example.net; dmarc=fail",
	"X-Spam-Status": "No, score=0.1",
});

const SPAM_FLAGGED_DMARC_PASS = eml({
	From: "Sender <someone@example.com>",
	"Authentication-Results": "mx.example.com; dmarc=pass",
	"X-Spam-Status": "Yes, score=6.0",
});

const FROM_SOMEONE = eml({ From: "Sender <someone@example.com>" });

const TRAVEL_INVITATION = eml({
	From: "Someone <someone@example.com>",
	Subject: "You have a new invitation to Travel",
});

const ICAL_UID = "invite-4711@example.test";

const invitation = (
	sequence = 0,
	method = "REQUEST",
	start = "DTSTART:20260901T080000Z",
): Buffer =>
	Buffer.from(
		[
			"From: Organizer <organizer@example.test>",
			"To: user@example.test",
			"Subject: Quarterly review",
			'Content-Type: multipart/alternative; boundary="bnd"',
			"",
			"--bnd",
			"Content-Type: text/plain",
			"",
			"You are invited.",
			"--bnd",
			`Content-Type: text/calendar; method=${method}; charset="UTF-8"`,
			"",
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Example Corp//Scheduler//EN",
			`METHOD:${method}`,
			"BEGIN:VEVENT",
			`UID:${ICAL_UID}`,
			"DTSTAMP:20260801T090000Z",
			`SEQUENCE:${sequence}`,
			start,
			"SUMMARY:Quarterly review",
			"ORGANIZER:mailto:organizer@example.test",
			"END:VEVENT",
			"END:VCALENDAR",
			"--bnd--",
			"",
		].join("\r\n"),
	);

const MISSING_BODY = "file:///nonexistent/remit/body.eml";

interface World {
	store: Store;
	imap: FakeImapServer;
	queue: RecordingQueue;
	account: AccountItem;
	inbox: MailboxItem;
	junk: MailboxItem;
	archive: MailboxItem;
	travel: MailboxItem;
}

let world: World;

beforeEach(async () => {
	const store = await openStore();
	const account = await seedAccount(store);
	const imap = new FakeImapServer();
	for (const path of ["INBOX", "Junk", "Archive", "Travel"])
		imap.addFolder(path);
	world = {
		store,
		imap,
		queue: recordingQueue(),
		account,
		inbox: await seedMailbox(store, account, "INBOX"),
		junk: await seedMailbox(store, account, "Junk", { specialUse: "Junk" }),
		archive: await seedMailbox(store, account, "Archive", {
			specialUse: "Archive",
		}),
		travel: await seedMailbox(store, account, "Travel"),
	};
});

afterEach(async () => {
	await world.store.close();
});

interface Wiring {
	storage?: StorageService;
	placement?: boolean;
	filters?: boolean;
	quarantine?: boolean;
	unsubscribe?: boolean;
	calendar?: boolean;
	maxMailTextBytes?: number;
}

const bodySync = (wiring: Wiring = {}): BodySyncService => {
	const { store } = world;
	const placementMoveService = new PlacementMoveService({
		messageService: store.message,
		markerService: store.placementMove,
		addressService: store.address,
		mailboxSpecialUseService: store.mailboxSpecialUse,
		mailboxService: store.mailbox,
		queue: world.queue,
	});
	const flagQueueService = new FlagQueueService({
		messageFlagService: store.messageFlag,
		messageService: store.message,
		threadMessageService: store.threadMessage,
		markerService: store.flagPush,
		flagPushService: new FlagPushService({
			markerService: store.flagPush,
			queue: world.queue.fifo,
		}),
	});
	return new BodySyncService(
		store.message,
		wiring.storage ?? store.storage(),
		store.threadMessage,
		store.address,
		store.mailboxSpecialUse,
		store.envelope,
		new SyncWarningService(store.syncWarning),
		spamConfigFor(store),
		wiring.maxMailTextBytes ?? Number.POSITIVE_INFINITY,
		silentLog,
		wiring.placement
			? {
					mailboxSpecialUseService: store.mailboxSpecialUse,
					placementMoveService,
					junkRescueService: store.junkRescue,
				}
			: undefined,
		wiring.filters
			? {
					filterService: store.filter,
					messageLabelService: store.messageLabel,
					mailboxService: store.mailbox,
					labelMailboxService: store.labelMailbox,
					placementMoveService,
				}
			: undefined,
		wiring.quarantine
			? {
					quarantineService: new QuarantineService(
						store.quarantine,
						store.mailboxSpecialUse,
						"sha-test",
						silentLog,
					),
					mailboxId: world.inbox.mailboxId,
					uidValidity: world.inbox.uidValidity,
					attempts: 1,
				}
			: undefined,
		wiring.unsubscribe ? { flagQueueService } : undefined,
		wiring.calendar
			? {
					calendarSuggestionService: store.calendarSuggestion,
					calendarStore: store.calendarStore,
					filterService: store.filter,
					accountService: store.account,
				}
			: undefined,
	);
};

const placementOf = (mailbox: MailboxItem): BodySyncFolder => ({
	mailboxId: mailbox.mailboxId,
	fullPath: mailbox.fullPath,
	uidValidity: mailbox.uidValidity,
	placement:
		mailbox === world.inbox
			? "inbox"
			: mailbox === world.junk
				? "junk"
				: "other",
	initialSyncCompletedAt: mailbox === world.junk ? 1 : undefined,
	createdAt: mailbox.createdAt,
});

// Mail arrives now, after any filter the test set up: a filter acts only on
// mail delivered after its rule was set.
const arrive = async (
	raw: Buffer,
	mailbox: MailboxItem = world.inbox,
	update: UpdateMessageInput = {},
	internalDate: Date = new Date(),
): Promise<string> => {
	const uid = world.imap.deliver(mailbox.fullPath, raw, { internalDate });
	await syncFolder(world.store, world.account, mailbox, world.imap);
	const { messageId } = await messageAtUid(world.store, mailbox, uid);
	await world.store.message.update(messageId, update);
	return messageId;
};

const read = (
	service: BodySyncService,
	messageId: string,
	mailbox: MailboxItem = world.inbox,
) =>
	service.fetchAndGetBody(
		messageId,
		world.account.accountId,
		world.account.accountConfigId,
		placementOf(mailbox),
		async () => world.imap.connection(),
	);

const sync = (
	service: BodySyncService,
	messageIds: string[],
	options: {
		force?: boolean;
		mailbox?: MailboxItem;
		concurrency?: number;
		bytesInFlight?: number;
	} = {},
) =>
	service.syncBodies(
		messageIds,
		world.account.accountId,
		world.account.accountConfigId,
		placementOf(options.mailbox ?? world.inbox),
		async () => world.imap.connection(),
		{
			force: options.force ?? false,
			concurrency: options.concurrency ?? 1,
			bytesInFlight: options.bytesInFlight ?? 64 * 1024 * 1024,
			isLastAttempt: true,
		},
	);

const flagSender = async (email: string, flags: AddressFlags) => {
	const [localPart, domain] = email.split("@");
	const addressId = deriveAddressId(world.account.accountConfigId, email);
	await world.store.address.upsertAddress({
		addressId,
		accountConfigId: world.account.accountConfigId,
		localPart,
		domain,
		normalizedEmail: email,
		normalizedCompound: email,
	});
	await world.store.address.updateAddress(
		world.account.accountConfigId,
		addressId,
		{ flags },
	);
};

const messageRow = (messageId: string) => world.store.message.get(messageId);

const threadRows = (messageId: string) =>
	world.store.threadMessage.findAllByMessageId(
		world.account.accountConfigId,
		messageId,
	);

const addFilter = (
	clauses: Array<{ field: string; value: string }>,
	actionMailboxId: string = FILTER_NO_ACTION,
	actionLabelId: string = FILTER_NO_ACTION,
) =>
	world.store.filter.create({
		accountConfigId: world.account.accountConfigId,
		name: "rule",
		scope: FilterScope.Standing,
		rule: filterRuleFromClauses({
			matchOperator: FilterMatchOperator.And,
			literalClauses: clauses as never,
		}),
		actionMailboxId,
		actionLabelId,
	});

describe("classification is decided on the pass that first stores a body", () => {
	it("writes the category, the examined mark and every denormalized field", async () => {
		const messageId = await arrive(LINKEDIN);
		await world.store.threadMessage.create({
			...(await threadRows(messageId))[0],
			threadId: "drifted-root",
		});

		await sync(bodySync(), [messageId]);

		const row = await messageRow(messageId);
		assert.equal(row.category, MessageCategory.social);
		assert.equal(row.classificationState, MessageClassificationState.Examined);
		assert.ok(row.bodyStorageKey);
		assert.equal(row.contentHash, contentHashOf(LINKEDIN));
		const rows = await threadRows(messageId);
		assert.equal(rows.length, 2);
		for (const thread of rows) {
			assert.equal(thread.category, MessageCategory.social);
			assert.equal(thread.listId, "invitations.linkedin.com");
			assert.equal(thread.snippet, "invitation body text");
		}
	});

	it("examines a body the classifier has nothing to say about once", async () => {
		const messageId = await arrive(PERSONAL);
		const service = bodySync();

		await sync(service, [messageId]);
		const second = await sync(service, [messageId]);

		assert.equal(second.skippedCount, 1);
		const row = await messageRow(messageId);
		assert.equal(row.classificationState, MessageClassificationState.Examined);
	});

	it("leaves mail stored before the classifier ran for the backfill to find", async () => {
		const messageId = await arrive(LINKEDIN, world.inbox, {
			bodyStorageKey: MISSING_BODY,
			classificationState: MessageClassificationState.NotExamined,
		});

		const result = await sync(bodySync(), [messageId]);

		assert.equal(result.skippedCount, 1);
		const row = await messageRow(messageId);
		assert.equal(
			row.classificationState,
			MessageClassificationState.NotExamined,
		);
		assert.equal(row.category, MessageCategory.uncategorized);
	});

	it("classifies by the sender's category override instead of the headers", async () => {
		await flagSender("messages-noreply@linkedin.com", {
			category: { value: MessageCategory.personal, setAt: 1 },
		});
		const messageId = await arrive(LINKEDIN);

		await read(bodySync(), messageId);

		assert.equal(
			(await messageRow(messageId)).category,
			MessageCategory.personal,
		);
		assert.equal(
			(await threadRows(messageId))[0].category,
			MessageCategory.personal,
		);
	});

	it("does not reach back to examined mail when the sender is reclassified later", async () => {
		const messageId = await arrive(LINKEDIN, world.inbox, {
			bodyStorageKey: MISSING_BODY,
			classificationState: MessageClassificationState.Examined,
		});
		await flagSender("messages-noreply@linkedin.com", {
			category: { value: MessageCategory.transactional, setAt: 1 },
		});

		await sync(bodySync(), [messageId]);

		assert.equal(
			(await messageRow(messageId)).category,
			MessageCategory.uncategorized,
		);
	});
});

describe("a re-store re-fetches bytes and re-decides nothing", () => {
	const decidedRow = (
		overrides: UpdateMessageInput = {},
	): UpdateMessageInput => ({
		bodyStorageKey: MISSING_BODY,
		category: MessageCategory.marketing,
		classificationState: MessageClassificationState.Examined,
		placementDecidedAt: 500,
		...overrides,
	});

	for (const path of ["the missing-object read", "a forced sync"] as const) {
		const restore = (
			service: BodySyncService,
			messageId: string,
			mailbox: MailboxItem = world.inbox,
		) =>
			path === "a forced sync"
				? sync(service, [messageId], { force: true, mailbox })
				: read(service, messageId, mailbox);

		it(`keeps category, placement and read state through ${path}`, async () => {
			await flagSender("support@evil-mimic.example", {
				blocked: { value: true, setAt: 1 },
				category: { value: MessageCategory.personal, setAt: 1 },
				unsubscribed: { value: true, setAt: 1 },
			});
			const messageId = await arrive(DEMOTE, world.inbox, decidedRow());

			await restore(
				bodySync({ placement: true, filters: true, unsubscribe: true }),
				messageId,
			);

			const row = await messageRow(messageId);
			assert.notEqual(row.bodyStorageKey, MISSING_BODY);
			assert.equal(row.contentHash, contentHashOf(DEMOTE));
			assert.equal(row.category, MessageCategory.marketing);
			assert.equal(row.mailboxId, world.inbox.mailboxId);
			assert.equal(row.movedByRemit, false);
			assert.equal(row.placementDecidedAt, 500);
			assert.equal((await threadRows(messageId))[0].isRead, false);
			assert.deepEqual(world.queue.sent, []);
		});

		it(`records the host the new bytes came from through ${path}`, async () => {
			const messageId = await arrive(
				PERSONAL,
				world.inbox,
				decidedRow({
					authResult: {
						dmarc: "Pass",
						bodyOrigin: { imapHost: "imap.gmail.com", checksumSha256: "old" },
					},
				}),
			);

			await restore(bodySync(), messageId);

			assert.deepEqual((await messageRow(messageId)).authResult, {
				dmarc: "Pass",
				bodyOrigin: {
					imapHost: "imap.example.com",
					checksumSha256: computeChecksum(PERSONAL),
				},
			});
		});

		it(`does not re-fire a standing filter through ${path}`, async () => {
			await addFilter(
				[{ field: FilterClauseField.Subject, value: "invitation" }],
				world.junk.mailboxId,
			);
			const messageId = await arrive(
				TRAVEL_INVITATION,
				world.travel,
				decidedRow(),
			);

			await restore(bodySync({ filters: true }), messageId, world.travel);

			const row = await messageRow(messageId);
			assert.equal(row.mailboxId, world.travel.mailboxId);
			assert.equal(row.filterMove, undefined);
		});

		it(`makes the re-stored body findable by a word in it through ${path}`, async () => {
			const messageId = await arrive(PERSONAL, world.inbox, decidedRow());

			await restore(bodySync(), messageId);

			const found = await world.store.threadMessage.searchByDate(
				world.account.accountConfigId,
				{ query: "night" },
				{ mailboxIds: new Set([world.inbox.mailboxId]) },
			);
			assert.deepEqual(
				found.items.map((item) => item.messageId),
				[messageId],
			);
		});
	}

	it("first-stores the never-stored message of a forced batch with the full pass", async () => {
		await addFilter(
			[{ field: FilterClauseField.Subject, value: "invitation" }],
			world.travel.mailboxId,
		);
		const stored = await arrive(DEMOTE, world.inbox, decidedRow());
		const fresh = await arrive(TRAVEL_INVITATION);

		const result = await sync(
			bodySync({ placement: true, filters: true }),
			[stored, fresh],
			{ force: true },
		);

		assert.deepEqual(result.syncedMessageIds.sort(), [fresh, stored].sort());
		assert.equal((await messageRow(stored)).mailboxId, world.inbox.mailboxId);
		const filed = await messageRow(fresh);
		assert.equal(filed.mailboxId, world.travel.mailboxId);
		assert.equal(filed.movedByRemit, true);
	});
});

describe("placement follows the sender's flags", () => {
	it("files a blocked sender's inbox mail to Junk with no authentication signal", async () => {
		await flagSender("someone@example.com", {
			blocked: { value: true, setAt: 1_000 },
		});
		const messageId = await arrive(FROM_SOMEONE);

		await read(bodySync({ placement: true }), messageId);

		const row = await messageRow(messageId);
		assert.equal(row.mailboxId, world.junk.mailboxId);
		assert.equal(row.movedByRemit, true);
		assert.ok(row.placementDecidedAt);
		assert.equal(
			(await world.store.placementMove.find(messageId))?.state,
			"queued",
		);
		assert.deepEqual(
			world.queue.sent.map((event) => event.body.type),
			["PLACEMENT_MOVE_PUSH"],
		);
	});

	it("leaves an unflagged sender's inbox mail where it is", async () => {
		const messageId = await arrive(FROM_SOMEONE);

		await read(bodySync({ placement: true }), messageId);

		assert.equal(
			(await messageRow(messageId)).mailboxId,
			world.inbox.mailboxId,
		);
		assert.equal(await world.store.placementMove.find(messageId), null);
	});

	it("rescues from Junk when vip was set after blocked", async () => {
		await flagSender("someone@example.com", {
			blocked: { value: true, setAt: 1_000 },
			vip: { value: true, setAt: 5_000 },
		});
		const messageId = await arrive(SPAM_FLAGGED_DMARC_PASS, world.junk);

		await read(bodySync({ placement: true }), messageId, world.junk);

		assert.equal(
			(await messageRow(messageId)).mailboxId,
			world.inbox.mailboxId,
		);
	});

	for (const { name, messageIdHeader, lineEnd } of [
		{ name: "no Message-ID", messageIdHeader: "", lineEnd: "\r\n" },
		{ name: "an empty Message-ID", messageIdHeader: "<>", lineEnd: "\r\n" },
		{ name: "LF line ends", messageIdHeader: "", lineEnd: "\n" },
	]) {
		it(`leaves mail with ${name} in Junk when it is put back after a rescue`, async () => {
			await flagSender("someone@example.com", {
				wellknown: { value: true, setAt: 1_000 },
			});
			const headers = {
				From: "Sender <someone@example.com>",
				Date: "yesterday",
				"Message-ID": messageIdHeader,
			};
			const arriveInJunk = async (mail: Buffer) => {
				const raw = Buffer.from(mail.toString().replaceAll("\r\n", lineEnd));
				const messageId = await arrive(raw, world.junk);
				await sync(bodySync({ placement: true }), [messageId], {
					mailbox: world.junk,
				});
				return messageRow(messageId);
			};

			const rescued = await arriveInJunk(eml(headers, "Report 1."));
			const putBack = await arriveInJunk(
				eml({ "X-Spam-Status": "Yes", ...headers }, "Report 1."),
			);
			const another = await arriveInJunk(eml(headers, "Report 2."));

			assert.notEqual(putBack.messageId, rescued.messageId);
			assert.equal(rescued.mailboxId, world.inbox.mailboxId);
			assert.equal(putBack.mailboxId, world.junk.mailboxId);
			assert.equal(another.mailboxId, world.inbox.mailboxId);
		});
	}

	it("files an autoArchive sender's inbox mail to Archive", async () => {
		await flagSender("someone@example.com", {
			autoArchive: { value: true, setAt: 1_000 },
		});
		const messageId = await arrive(FROM_SOMEONE);

		await read(bodySync({ placement: true }), messageId);

		assert.equal(
			(await messageRow(messageId)).mailboxId,
			world.archive.mailboxId,
		);
	});

	it("lets a blocked demote win over autoArchive", async () => {
		await flagSender("someone@example.com", {
			blocked: { value: true, setAt: 1_000 },
			autoArchive: { value: true, setAt: 1_000 },
		});
		const messageId = await arrive(FROM_SOMEONE);

		await read(bodySync({ placement: true }), messageId);

		assert.equal((await messageRow(messageId)).mailboxId, world.junk.mailboxId);
	});

	it("files a cleared autoArchive sender's Junk arrival to Archive", async () => {
		await flagSender("someone@example.com", {
			autoArchive: { value: true, setAt: 1_000 },
			neverSpam: { value: true, setAt: 1_000 },
		});
		const messageId = await arrive(SPAM_FLAGGED_DMARC_PASS, world.junk);

		await read(bodySync({ placement: true }), messageId, world.junk);

		assert.equal(
			(await messageRow(messageId)).mailboxId,
			world.archive.mailboxId,
		);
	});

	it("does not re-file mail Remit already placed", async () => {
		await flagSender("someone@example.com", {
			autoArchive: { value: true, setAt: 1_000 },
		});
		const messageId = await arrive(FROM_SOMEONE, world.inbox, {
			movedByRemit: true,
		});

		await read(bodySync({ placement: true }), messageId);

		assert.equal(
			(await messageRow(messageId)).mailboxId,
			world.inbox.mailboxId,
		);
	});
});

describe("a standing filter runs on the first store", () => {
	it("moves the message and records where it came from", async () => {
		const filter = await addFilter(
			[{ field: FilterClauseField.Subject, value: "invitation" }],
			world.travel.mailboxId,
		);
		const messageId = await arrive(TRAVEL_INVITATION);

		await read(bodySync({ filters: true }), messageId);

		const row = await messageRow(messageId);
		assert.equal(row.mailboxId, world.travel.mailboxId);
		assert.equal(row.movedByRemit, true);
		assert.deepEqual(
			{
				filterId: row.filterMove?.filterId,
				sourceMailboxId: row.filterMove?.sourceMailboxId,
				destinationMailboxId: row.filterMove?.destinationMailboxId,
			},
			{
				filterId: filter.filterId,
				sourceMailboxId: world.inbox.mailboxId,
				destinationMailboxId: world.travel.mailboxId,
			},
		);
	});

	it("moves nothing for a filter with no rules", async () => {
		await addFilter([], world.travel.mailboxId);
		const messageId = await arrive(TRAVEL_INVITATION);

		await read(bodySync({ filters: true }), messageId);

		const row = await messageRow(messageId);
		assert.equal(row.mailboxId, world.inbox.mailboxId);
		assert.equal(row.filterMove, undefined);
		assert.deepEqual(world.queue.sent, []);
	});

	it("leaves mail delivered before the rule was set where it is", async () => {
		await addFilter(
			[{ field: FilterClauseField.Subject, value: "invitation" }],
			world.travel.mailboxId,
		);
		const messageId = await arrive(
			TRAVEL_INVITATION,
			world.inbox,
			{},
			new Date("2023-07-15T08:00:00Z"),
		);

		await read(bodySync({ filters: true }), messageId);

		const row = await messageRow(messageId);
		assert.equal(row.mailboxId, world.inbox.mailboxId);
		assert.equal(row.filterMove, undefined);
	});

	it("leaves mail filed outside Inbox and Junk where it is", async () => {
		await addFilter(
			[{ field: FilterClauseField.Subject, value: "invitation" }],
			world.travel.mailboxId,
		);
		const messageId = await arrive(TRAVEL_INVITATION, world.archive);

		await sync(bodySync({ filters: true }), [messageId], {
			mailbox: world.archive,
		});

		const row = await messageRow(messageId);
		assert.ok(row.bodyStorageKey);
		assert.equal(row.mailboxId, world.archive.mailboxId);
		assert.equal(row.filterMove, undefined);
	});

	it("records no move for a message already in the filter's destination", async () => {
		await addFilter(
			[{ field: FilterClauseField.Subject, value: "invitation" }],
			world.travel.mailboxId,
		);
		const messageId = await arrive(TRAVEL_INVITATION, world.travel);

		await read(bodySync({ filters: true }), messageId, world.travel);

		const row = await messageRow(messageId);
		assert.equal(row.filterMove, undefined);
		assert.equal(row.movedByRemit, false);
	});
});

describe("an unsubscribed sender's mail is marked read once", () => {
	it("marks it read on the first store", async () => {
		await flagSender("someone@example.com", {
			unsubscribed: { value: true, setAt: 1 },
		});
		const messageId = await arrive(FROM_SOMEONE);

		await read(bodySync({ unsubscribe: true }), messageId);

		assert.equal((await threadRows(messageId))[0].isRead, true);
		assert.ok(
			await world.store.flagPush.find(messageId, "\\Seen"),
			"the read owes IMAP a \\Seen push",
		);
	});

	it("leaves read state alone once the flag is unset", async () => {
		await flagSender("someone@example.com", {
			unsubscribed: { value: false, setAt: 1 },
		});
		const messageId = await arrive(FROM_SOMEONE);

		await read(bodySync({ unsubscribe: true }), messageId);

		assert.equal((await threadRows(messageId))[0].isRead, false);
	});
});

describe("mail whose text comes long after it", () => {
	const later = (t: TestContext) =>
		t.mock.timers.enable({
			apis: ["Date"],
			now: Date.now() + TEXT_IS_LATE_AFTER_MS + 1000,
		});

	for (const path of ["a sync", "opening it"] as const) {
		const store = (service: BodySyncService, messageId: string) =>
			path === "a sync" ? sync(service, [messageId]) : read(service, messageId);

		it(`gets a filter's label and stays where it is, through ${path}`, async (t) => {
			const label = await world.store.label.create({
				accountConfigId: world.account.accountConfigId,
				name: "Trips",
			});
			await addFilter(
				[{ field: FilterClauseField.Subject, value: "invitation" }],
				world.travel.mailboxId,
				label.labelId,
			);
			const messageId = await arrive(TRAVEL_INVITATION);
			later(t);

			await store(bodySync({ filters: true, placement: true }), messageId);

			const row = await messageRow(messageId);
			assert.ok(row.bodyStorageKey);
			assert.equal(row.mailboxId, world.inbox.mailboxId);
			assert.equal(row.filterMove, undefined);
			assert.equal(row.movedByRemit, false);
			assert.deepEqual(
				(await world.store.messageLabel.listByMessageId(messageId)).map(
					({ labelId }) => labelId,
				),
				[label.labelId],
			);
			assert.deepEqual(world.queue.sent, []);
		});

		it(`stays unread in the Inbox when its sender is blocked or unsubscribed, through ${path}`, async (t) => {
			await flagSender("someone@example.com", {
				blocked: { value: true, setAt: 1 },
				unsubscribed: { value: true, setAt: 1 },
			});
			const messageId = await arrive(FROM_SOMEONE);
			later(t);

			await store(bodySync({ placement: true, unsubscribe: true }), messageId);

			const row = await messageRow(messageId);
			assert.ok(row.bodyStorageKey);
			assert.equal(row.mailboxId, world.inbox.mailboxId);
			assert.equal((await threadRows(messageId))[0].isRead, false);
			assert.deepEqual(world.queue.sent, []);
		});
	}

	it("is not taken out of Junk or into Archive", async (t) => {
		await flagSender("someone@example.com", {
			autoArchive: { value: true, setAt: 1 },
			vip: { value: true, setAt: 1 },
		});
		const inInbox = await arrive(FROM_SOMEONE);
		const inJunk = await arrive(FROM_SOMEONE, world.junk);
		later(t);
		const service = bodySync({ placement: true });

		await sync(service, [inInbox]);
		await sync(service, [inJunk], { mailbox: world.junk });

		assert.equal((await messageRow(inInbox)).mailboxId, world.inbox.mailboxId);
		const row = await messageRow(inJunk);
		assert.ok(row.bodyStorageKey);
		assert.equal(row.mailboxId, world.junk.mailboxId);
	});
});

describe("a text that was asked for because it got lost", () => {
	it("is left as it is when it is back in the storage", async () => {
		const storage = world.store.storage();
		const messageId = await arrive(PERSONAL);
		await sync(bodySync({ storage }), [messageId]);
		const { bodyStorageKey } = await messageRow(messageId);
		const fetches = world.imap.commands("BODY").length;

		await sync(bodySync({ storage }), [messageId], { force: true });

		assert.equal(world.imap.commands("BODY").length, fetches);
		assert.equal((await messageRow(messageId)).bodyStorageKey, bodyStorageKey);
	});
});

describe("reading a message the mail server no longer holds", () => {
	const gone = async (
		placement?: Pick<MessageItem, "status" | "syncStatus">,
	) => {
		const messageId = await arrive(FROM_SOMEONE);
		const { uid } = await messageRow(messageId);
		if (placement) {
			await world.store.message.transitionPlacement(
				messageId,
				{ status: "active" },
				placement,
			);
		}
		world.imap.expunge("INBOX", uid);
		const outcome = await read(bodySync(), messageId).then(
			() => assert.fail("expected the read to be refused"),
			(error: unknown) => error,
		);
		return { messageId, outcome };
	};

	it("answers 404 and keeps the row, because only one folder was asked", async () => {
		const { messageId, outcome } = await gone();

		assert.ok(outcome instanceof MessageGoneFromServerError);
		assert.equal(outcome.statusCode, 404);
		assert.equal((await threadRows(messageId)).length, 1);
	});

	it("answers 409 and deletes nothing while our own move is in flight", async () => {
		const { messageId, outcome } = await gone({
			status: "moving",
			syncStatus: "pending",
		});

		assert.ok(outcome instanceof MessagePlacementUnsettledError);
		assert.equal(outcome.statusCode, 409);
		assert.equal((await threadRows(messageId)).length, 1);
	});

	// Nothing is under way for such a row, so a wait would have no end.
	it("answers 404 and keeps the row when a move, delete or search ended without the mail", async () => {
		const { messageId, outcome } = await gone({
			status: "active",
			syncStatus: "abandoned",
		});

		assert.ok(outcome instanceof MessageGoneFromServerError);
		assert.equal((await threadRows(messageId)).length, 1);
	});

	it("answers 409 and stores nothing of the mail that has its number in the folder it moves to", async () => {
		const messageId = await arrive(FROM_SOMEONE);
		const { uid } = await messageRow(messageId);
		world.imap.deliver("Travel", PERSONAL, { uid });
		await world.store.message.transitionPlacement(
			messageId,
			{ status: "active" },
			{
				status: "moving",
				mailboxId: world.travel.mailboxId,
				originalMailboxId: world.inbox.mailboxId,
				originalUid: uid,
			},
		);

		await assert.rejects(
			read(bodySync(), messageId, world.travel),
			(error: unknown) =>
				error instanceof MessagePlacementUnsettledError &&
				error.statusCode === 409,
		);

		const row = await messageRow(messageId);
		assert.equal(row.bodyStorageKey, undefined);
		assert.equal(row.contentHash, undefined);
	});

	it("answers 409 when another writer moved the row while the server was asked", async () => {
		const messageId = await arrive(FROM_SOMEONE);
		const { uid } = await messageRow(messageId);
		world.imap.expunge("INBOX", uid);
		world.imap.onFetchBody = async () => {
			await world.store.message.transitionPlacement(
				messageId,
				{ status: "active" },
				{ mailboxId: world.travel.mailboxId, uid: 99 },
			);
		};

		await assert.rejects(
			read(bodySync(), messageId),
			MessagePlacementUnsettledError,
		);
		assert.equal((await threadRows(messageId)).length, 1);
	});

	it("reads a mail of a folder that was made anew while its connection had it open", async () => {
		const connection: IImapConnection = world.imap.connection();
		const { openBox } = connection;
		// As the imapflow adapter: an open folder is not selected again unasked.
		let opened: Awaited<ReturnType<typeof openBox>> | undefined;
		connection.openBox = async (path, readOnly, reselect) => {
			if (!opened || reselect) opened = await openBox(path, readOnly);
			return opened;
		};
		const readOver = async (messageId: string) => {
			const { accountId, accountConfigId } = world.account;
			const inbox = await world.store.mailbox.get(
				accountId,
				world.inbox.mailboxId,
			);
			return bodySync().fetchAndGetBody(
				messageId,
				accountId,
				accountConfigId,
				{ ...placementOf(world.inbox), uidValidity: inbox.uidValidity },
				async () =>
					guardConnectionCursor(
						connection,
						{ mailboxService: world.store.mailbox },
						accountId,
						inbox,
					),
			);
		};
		await readOver(await arrive(FROM_SOMEONE));

		const uidValidity = world.inbox.uidValidity + 1;
		world.imap.setUidValidity("INBOX", uidValidity);
		await world.store.mailbox.update(
			world.account.accountId,
			world.inbox.mailboxId,
			{ uidValidity },
		);
		const { text } = await readOver(await arrive(FROM_SOMEONE));

		assert.ok(text);
	});

	it("fails loudly and deletes nothing when the server still lists the UID", async () => {
		const messageId = await arrive(FROM_SOMEONE);
		const connection = world.imap.connection();
		connection.fetchMessageBody = async () => null;

		await assert.rejects(
			bodySync().fetchAndGetBody(
				messageId,
				world.account.accountId,
				world.account.accountConfigId,
				placementOf(world.inbox),
				async () => connection,
			),
			/which the server still lists/,
		);
		assert.ok(await messageRow(messageId));
	});
});

describe("body sync and the quarantine", () => {
	it("skips a uid already set aside without fetching it", async () => {
		const messageId = await arrive(FROM_SOMEONE);
		const { uid } = await messageRow(messageId);
		await new QuarantineService(
			world.store.quarantine,
			world.store.mailboxSpecialUse,
			"sha-test",
			silentLog,
		).record(
			{
				accountId: world.account.accountId,
				accountConfigId: world.account.accountConfigId,
				mailboxId: world.inbox.mailboxId,
				mailboxPath: "INBOX",
				uidValidity: world.inbox.uidValidity,
				attempts: 3,
			},
			{ messageId, uid },
			{ stage: "BodyParse", code: "UnreadableBody", message: "boundary" },
		);

		const result = await bodySync({ quarantine: true }).syncBodies(
			[messageId],
			world.account.accountId,
			world.account.accountConfigId,
			{ ...placementOf(world.inbox), uidValidity: world.inbox.uidValidity },
			async () => assert.fail("a quarantined message is not fetched"),
			{
				force: false,
				concurrency: 1,
				bytesInFlight: 64 * 1024 * 1024,
				isLastAttempt: true,
			},
		);

		assert.equal(result.skippedCount, 1);
		assert.equal((await messageRow(messageId)).bodyStorageKey, undefined);
	});

	it("sets aside only the mail whose text is too large, and never fetches it again", async () => {
		const large = await arrive(PERSONAL);
		const { uid } = await messageRow(large);
		const held = world.imap.folder("INBOX").messages.get(uid);
		assert.ok(held);
		held.raw = Buffer.from(`Subject: long\r\n\r\n${"a ".repeat(50_000)}`);
		const others = [await arrive(FROM_SOMEONE), await arrive(FROM_SOMEONE)];
		const wiring = { quarantine: true, maxMailTextBytes: 50_000 };

		await sync(bodySync(wiring), [large, ...others]);

		assert.equal((await messageRow(large)).bodyStorageKey, undefined);
		for (const other of others) {
			assert.ok((await messageRow(other)).bodyStorageKey);
		}
		const setAside = await world.store.quarantine.listByAccountConfigId(
			world.account.accountConfigId,
		);
		assert.deepEqual(
			setAside.map((item) => [item.uid, item.failureCode]),
			[[uid, "TooLarge"]],
		);
		const fetches = world.imap.commands("BODY").length;
		await sync(bodySync(wiring), [large, ...others]);
		assert.equal(world.imap.commands("BODY").length, fetches);
	});

	it("drops the warning of a mail that it sets aside", async () => {
		const messageId = await arrive(PERSONAL);
		const { uid } = await messageRow(messageId);
		const held = world.imap.folder("INBOX").messages.get(uid);
		assert.ok(held);
		held.raw = Buffer.from(`X-Long: ${"a".repeat(1024 * 1024)}`);
		const { account, inbox, store } = world;
		await store.syncWarning.recordFailures([
			{
				accountConfigId: account.accountConfigId,
				accountId: account.accountId,
				mailboxId: inbox.mailboxId,
				uidValidity: inbox.uidValidity,
				uid,
				stage: "Body",
			},
		]);

		await sync(bodySync({ quarantine: true }), [messageId]);

		const setAside = await store.quarantine.listByAccountConfigId(
			account.accountConfigId,
		);
		assert.deepEqual(
			setAside.map((item) => item.uid),
			[uid],
		);
		assert.deepEqual(
			await store.syncWarning.listByMailboxId(inbox.mailboxId),
			[],
		);
	});

	it("requeues a storage failure rather than calling the message unreadable", async () => {
		const messageId = await arrive(FROM_SOMEONE);

		const { faults } = await sync(
			bodySync({ quarantine: true, storage: world.store.brokenStorage() }),
			[messageId],
		);

		assert.equal(faults.length, 1);

		assert.deepEqual(
			await world.store.quarantine.listByAccountConfigId(
				world.account.accountConfigId,
			),
			[],
		);
		assert.equal((await messageRow(messageId)).bodyStorageKey, undefined);
	});
});

describe("the choices for a sender whose domain has special letters", () => {
	const PUNY = "info@xn--bcher-kva.example";
	const FROM_PUNY = eml({ From: `Shop <${PUNY}>` });

	it("files a blocked sender's mail to Junk", async () => {
		await flagSender(PUNY, { blocked: { value: true, setAt: 1 } });
		const messageId = await arrive(FROM_PUNY);

		await sync(bodySync({ placement: true }), [messageId]);

		assert.equal((await messageRow(messageId)).mailboxId, world.junk.mailboxId);
	});

	it("applies the category and the unsubscribe choice", async () => {
		await flagSender(PUNY, {
			category: { value: MessageCategory.social, setAt: 1 },
			unsubscribed: { value: true, setAt: 1 },
		});
		const messageId = await arrive(FROM_PUNY);

		await sync(bodySync({ unsubscribe: true }), [messageId]);

		const [thread] = await threadRows(messageId);
		assert.equal(thread.category, MessageCategory.social);
		assert.equal(thread.isRead, true);
	});
});

describe("counting the sender of a stored mail", () => {
	const inboundCounts = async (email: string): Promise<number[]> => {
		const { accountConfigId } = world.account;
		const rows = await world.store.address.getAddress(accountConfigId, [
			deriveAddressId(accountConfigId, email),
		]);
		return rows.map(({ inboundCount }) => inboundCount);
	};

	it("counts a sender whose domain the mail server spells in ASCII", async () => {
		const messageId = await arrive(
			eml({ From: "Shop <info@xn--bcher-kva.example>" }),
		);

		const result = await sync(bodySync(), [messageId]);

		assert.deepEqual(result.faults, []);
		assert.deepEqual(await inboundCounts("info@xn--bcher-kva.example"), [1]);
	});

	it("counts the sender as the text spells it when both spellings have a row", async () => {
		await flagSender("info@bücher.example", {});
		const messageId = await arrive(
			eml({ From: "Shop <info@xn--bcher-kva.example>" }),
		);

		await sync(bodySync(), [messageId]);

		assert.deepEqual(await inboundCounts("info@bücher.example"), [1]);
		assert.deepEqual(await inboundCounts("info@xn--bcher-kva.example"), [0]);
	});

	it("does not count a sender whose domain only looks like the one in the text", async () => {
		await flagSender("info@bank.example", {});
		const messageId = await arrive(
			eml({ From: "Bank <info@ｂａｎｋ.example>" }),
		);

		await sync(bodySync(), [messageId]);

		assert.deepEqual(await inboundCounts("info@bank.example"), [0]);
	});

	it("leaves out a sender that the address book does not take", async () => {
		const messageId = await arrive(eml({ From: "cron <root@server>" }));

		const { text } = await read(bodySync(), messageId);

		assert.equal(text, "body");
		assert.deepEqual(await inboundCounts("root@server"), []);
	});

	it("keeps the mail stored when the count fails", async (t) => {
		const messageId = await arrive(FROM_SOMEONE);
		t.mock.method(world.store.address, "incrementInboundCount", async () => {
			throw new Error("database is locked");
		});

		const result = await sync(bodySync(), [messageId]);

		assert.deepEqual(result.faults, []);
		assert.deepEqual(result.syncedMessageIds, [messageId]);
	});
});

describe("mail-derived calendar suggestions", () => {
	const suggestions = (messageId: string) =>
		world.store.calendarSuggestion.listByMessage(
			world.account.accountConfigId,
			messageId,
		);

	it("writes a guest's REPLY onto the event the reader organizes, and offers no card for it", async () => {
		const collection = await provisionDefaultCalendar(
			world.store.calendarStore,
			world.account.accountConfigId,
		);
		const event = (extra: string[]) =>
			[
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"PRODID:-//test//EN",
				...extra,
				"BEGIN:VEVENT",
				"UID:organized-1@example.test",
				"DTSTAMP:20260801T090000Z",
				"SEQUENCE:0",
				"DTSTART:20260901T080000Z",
				"DTEND:20260901T090000Z",
				"SUMMARY:Planning",
				"ORGANIZER:mailto:me@example.com",
				`ATTENDEE;PARTSTAT=${extra.length === 0 ? "NEEDS-ACTION" : "ACCEPTED"}:mailto:guest@example.test`,
				"END:VEVENT",
				"END:VCALENDAR",
			].join("\r\n");
		const stored = await storeEvent(world.store.calendarStore, {
			accountConfigId: world.account.accountConfigId,
			calendarId: collection.calendarId,
			resourceName: "organized-1.ics",
			icalData: event([]),
		});
		const reply = event(["METHOD:REPLY"]).replace(
			"DTSTAMP:20260801T090000Z",
			"DTSTAMP:20260802T090000Z",
		);
		const messageId = await arrive(
			Buffer.from(
				[
					"From: Guest <guest@example.test>",
					"To: me@example.com",
					"Subject: Accepted: Planning",
					'Content-Type: text/calendar; method=REPLY; charset="UTF-8"',
					"",
					reply,
					"",
				].join("\r\n"),
			),
		);

		await read(bodySync({ calendar: true }), messageId);

		const object = await world.store.calendarObject.get(
			collection.calendarId,
			stored.calendarObjectId,
		);
		assert.match(
			object.icalData.replace(/\r\n[ \t]/g, ""),
			/PARTSTAT=ACCEPTED[^\r\n]*:mailto:guest@example\.test/,
		);
		assert.deepEqual(await suggestions(messageId), []);
	});

	it("offers an invitation as one Pending card carrying its bytes", async () => {
		const messageId = await arrive(invitation());

		await read(bodySync({ calendar: true }), messageId);

		const [row, ...rest] = await suggestions(messageId);
		assert.deepEqual(rest, []);
		assert.equal(row.state, CalendarSuggestionState.Pending);
		assert.equal(row.icalUid, ICAL_UID);
		assert.equal(row.method, CalendarInviteMethod.Request);
		assert.equal(row.organizer, "organizer@example.test");
		assert.match(row.icalData, /UID:invite-4711@example\.test/);
	});

	it("offers a card for the reader's own invitation only when the calendar lacks its event", async () => {
		const { store, account, imap } = world;
		imap.addFolder("Sent");
		const sent = await seedMailbox(store, account, "Sent", {
			specialUse: "Sent",
		});
		const own = invitation()
			.toString()
			.replaceAll("organizer@example.test", "Me@Example.com");
		const collection = await provisionDefaultCalendar(
			store.calendarStore,
			account.accountConfigId,
		);
		await storeEvent(store.calendarStore, {
			accountConfigId: account.accountConfigId,
			calendarId: collection.calendarId,
			resourceName: "own.ics",
			icalData: own
				.slice(own.indexOf("BEGIN:VCALENDAR"), own.indexOf("--bnd--"))
				.replace("METHOD:REQUEST\r\n", ""),
		});
		const held = await arrive(Buffer.from(own), sent);
		const elsewhere = await arrive(
			Buffer.from(own.replace(ICAL_UID, "elsewhere@example.test")),
			sent,
		);
		const service = bodySync({ calendar: true });

		await read(service, held, sent);
		await read(service, elsewhere, sent);

		assert.ok((await messageRow(held)).bodyStorageKey);
		assert.deepEqual(await suggestions(held), []);
		assert.equal((await suggestions(elsewhere)).length, 1);
	});

	it("reads a floating start in the collection's own zone", async () => {
		await world.store.calendarCollection.create({
			accountConfigId: world.account.accountConfigId,
			urlSegment: DEFAULT_CALENDAR_URL_SEGMENT,
			displayName: "Calendar",
			source: CalendarSource.Default,
			timezone: "Europe/Amsterdam",
		});
		const messageId = await arrive(
			invitation(0, "REQUEST", "DTSTART:20260901T100000"),
		);

		await read(bodySync({ calendar: true }), messageId);

		const [row] = await suggestions(messageId);
		assert.equal(row.dtStart, "2026-09-01T10:00:00+02:00");
		assert.equal(row.zoneCertainty, "Local");
	});

	it("offers no card for a sender the user muted", async () => {
		await addFilter([
			{ field: FilterClauseField.From, value: "organizer@example.test" },
		]);
		const messageId = await arrive(invitation());

		await read(bodySync({ calendar: true }), messageId);

		assert.deepEqual(await suggestions(messageId), []);
	});

	it("still offers a card when the rule about this sender files its mail", async () => {
		await addFilter(
			[{ field: FilterClauseField.From, value: "organizer@example.test" }],
			world.travel.mailboxId,
		);
		const messageId = await arrive(invitation());

		await read(bodySync({ calendar: true }), messageId);

		assert.equal((await suggestions(messageId)).length, 1);
	});

	it("leaves a mail it could not handle in its folder, so that a later try finds it there", async (t) => {
		await addFilter(
			[{ field: FilterClauseField.From, value: "organizer@example.test" }],
			world.travel.mailboxId,
		);
		const messageId = await arrive(invitation());
		const service = bodySync({ calendar: true, filters: true });
		const put = t.mock.method(
			world.store.calendarSuggestion,
			"put",
			async () => {
				throw new Error("made up");
			},
		);

		const { faults } = await sync(service, [messageId]);
		assert.match(String(faults[0]), /made up/);
		assert.equal(
			(await messageRow(messageId)).mailboxId,
			world.inbox.mailboxId,
		);

		put.mock.restore();
		await sync(service, [messageId]);
		assert.equal(
			(await messageRow(messageId)).mailboxId,
			world.travel.mailboxId,
		);
	});

	it("offers nothing on a re-store", async () => {
		const messageId = await arrive(invitation(), world.inbox, {
			bodyStorageKey: MISSING_BODY,
		});

		await read(bodySync({ calendar: true }), messageId);

		assert.deepEqual(await suggestions(messageId), []);
	});

	it("supersedes the earlier revision when a higher SEQUENCE arrives", async () => {
		const service = bodySync({ calendar: true });
		const first = await arrive(invitation(0));
		const second = await arrive(invitation(1));

		await read(service, first);
		await read(service, second);

		assert.equal(
			(await suggestions(first))[0].state,
			CalendarSuggestionState.Superseded,
		);
		assert.equal(
			(await suggestions(second))[0].state,
			CalendarSuggestionState.Pending,
		);
	});

	it("offers a cancellation as its own card", async () => {
		const messageId = await arrive(invitation(1, "CANCEL"));

		await read(bodySync({ calendar: true }), messageId);

		const [row] = await suggestions(messageId);
		assert.equal(row.method, CalendarInviteMethod.Cancel);
		assert.equal(row.acceptedCalendarObjectId, "");
	});

	it("stores the body when the iCalendar is unreadable", async () => {
		const messageId = await arrive(
			Buffer.from(
				[
					"From: Organizer <organizer@example.test>",
					'Content-Type: multipart/alternative; boundary="bnd"',
					"",
					"--bnd",
					"Content-Type: text/calendar",
					"",
					"BEGIN:VCALENDAR",
					"--bnd--",
					"",
				].join("\r\n"),
			),
		);

		await read(bodySync({ calendar: true }), messageId);

		assert.ok((await messageRow(messageId)).bodyStorageKey);
		assert.deepEqual(await suggestions(messageId), []);
	});

	it("stores the body when the invitation asks for too much work", async () => {
		const messageId = await arrive(
			invitation(
				0,
				"REQUEST",
				"DTSTART:20260901T080000Z\r\nRRULE:FREQ=DAILY;BYMONTHDAY=-31",
			),
		);

		await read(bodySync({ calendar: true }), messageId);

		assert.ok((await messageRow(messageId)).bodyStorageKey);
		assert.deepEqual(await suggestions(messageId), []);
	});
});

describe("a large mail is stored as it comes", () => {
	const largeMail = (subject: string): Buffer =>
		eml(
			{ From: "Sender <someone@example.com>", Subject: subject },
			`${subject} ${"0123456789 ".repeat(500_000)}`,
		);

	let storage: StorageService;
	beforeEach(() => {
		storage = world.store.storage();
	});

	const storedBody = (messageId: string) =>
		storage.retrieveMessageBody(
			world.account.accountConfigId,
			world.account.accountId,
			messageId,
		);

	/** Something happens once, before the second piece of a mail is fetched. */
	const beforeSecondPiece = (happens: () => void): void => {
		let pieces = 0;
		world.imap.onFetchBody = async () => {
			if (++pieces === 2) happens();
		};
	};

	const assertStored = async (messageId: string, raw: Buffer) => {
		assert.ok((await storedBody(messageId))?.equals(raw));
		const row = await messageRow(messageId);
		assert.ok(row.bodyStorageKey);
		assert.equal(row.contentHash, contentHashOf(raw));
		assert.equal(
			row.authResult?.bodyOrigin?.checksumSha256,
			computeChecksum(raw),
		);
	};

	const assertNotStored = async (messageId: string) => {
		assert.equal(await storedBody(messageId), null);
		assert.equal((await messageRow(messageId)).bodyStorageKey, undefined);
	};

	it("whole, with the hash and the checksum it has when it is fetched at once", async () => {
		const mails = [largeMail("one"), PERSONAL, largeMail("two")];
		const messageIds: string[] = [];
		for (const mail of mails) messageIds.push(await arrive(mail));

		const result = await sync(bodySync({ storage }), messageIds);

		assert.deepEqual(new Set(result.syncedMessageIds), new Set(messageIds));
		for (const [at, mail] of mails.entries()) {
			await assertStored(messageIds[at], mail);
		}
	});

	it("not at all when it is gone halfway, and the next one is", async () => {
		const next = largeMail("next");
		const messageIds = [await arrive(largeMail("gone")), await arrive(next)];
		const { uid } = await messageRow(messageIds[0]);
		beforeSecondPiece(() => world.imap.expunge("INBOX", uid));

		const result = await sync(
			bodySync({ storage, quarantine: true }),
			messageIds,
		);

		assert.deepEqual(result.failedMessageIds, [messageIds[0]]);
		await assertNotStored(messageIds[0]);
		await assertStored(messageIds[1], next);
	});

	it("not at all when the connection is lost, and whole on the next try", async () => {
		const mails = [largeMail("one"), largeMail("two")];
		const messageIds = [await arrive(mails[0]), await arrive(mails[1])];
		beforeSecondPiece(() => {
			throw new MailConnectionError("network", "socket hang up");
		});

		const cutOff = await sync(
			bodySync({ storage, quarantine: true }),
			messageIds,
		);

		assert.deepEqual(cutOff.failedMessageIds, messageIds);
		for (const messageId of messageIds) await assertNotStored(messageId);

		const again = await sync(bodySync({ storage }), cutOff.failedMessageIds);
		assert.deepEqual(again.syncedMessageIds, messageIds);
		await assertStored(messageIds[0], mails[0]);
	});

	it("not at all when it is gone while it is opened, which the next opening settles", async () => {
		const messageId = await arrive(largeMail("opened"));
		const { uid } = await messageRow(messageId);
		beforeSecondPiece(() => world.imap.expunge("INBOX", uid));

		await assert.rejects(
			read(bodySync({ storage }), messageId),
			MailCutOffError,
		);
		await assertNotStored(messageId);
		await assert.rejects(
			read(bodySync({ storage }), messageId),
			MessageGoneFromServerError,
		);
	});

	it("and fails the batch, not the mail, when it cannot be read back", async () => {
		const messageId = await arrive(largeMail("unreadable storage"));
		const awayAfterwards: StorageService = {
			...storage,
			retrieveStream: async () => {
				throw new Error("storage is away");
			},
		};

		const { faults } = await sync(
			bodySync({ storage: awayAfterwards, quarantine: true }),
			[messageId],
		);

		assert.match(String(faults[0]), /storage is away/);

		assert.deepEqual(
			await world.store.quarantine.listByAccountConfigId(
				world.account.accountConfigId,
			),
			[],
		);
	});
});

describe("a batch is stored with bounded concurrency", () => {
	const arriveBatch = async (
		size: number,
		tag: string,
		text = "body",
	): Promise<string[]> => {
		const messageIds: string[] = [];
		for (let i = 0; i < size; i++) {
			messageIds.push(
				await arrive(
					eml(
						{ From: `Sender ${i} <s${i}@example.com>`, Subject: `${tag} ${i}` },
						`${text} ${tag} ${i}`,
					),
				),
			);
		}
		return messageIds;
	};

	const storingInto = (
		failing: string | null,
	): { storage: StorageService; peak: () => number } => {
		const working = world.store.storage();
		const broken = world.store.brokenStorage();
		let active = 0;
		let peak = 0;
		return {
			peak: () => peak,
			storage: {
				...working,
				storeMessageBody: async (params) => {
					active++;
					peak = Math.max(peak, active);
					const target = params.messageId === failing ? broken : working;
					return target.storeMessageBody(params).finally(() => {
						active--;
					});
				},
			},
		};
	};

	it("stores every message of the batch at concurrency 4", async () => {
		const messageIds = await arriveBatch(6, "parallel");

		const result = await sync(bodySync(), messageIds, { concurrency: 4 });

		assert.deepEqual(result.syncedMessageIds, messageIds);
		for (const messageId of messageIds) {
			assert.ok((await messageRow(messageId)).bodyStorageKey);
		}
	});

	it("stores the neighbours already in flight when one store fails", async () => {
		const messageIds = await arriveBatch(4, "neighbours");
		const failing = messageIds[1];
		const { storage } = storingInto(failing);

		const { faults } = await sync(bodySync({ storage }), messageIds, {
			concurrency: 4,
		});

		assert.equal(faults.length, 1);
		assert.equal((await messageRow(failing)).bodyStorageKey, undefined);
		for (const messageId of messageIds.filter((id) => id !== failing)) {
			assert.ok((await messageRow(messageId)).bodyStorageKey);
		}
	});

	it("holds a body back while the ones in flight fill the byte budget", async () => {
		const large = "x".repeat(200_000);
		const messageIds = await arriveBatch(2, "large", large);
		const { storage, peak } = storingInto(null);

		const result = await sync(bodySync({ storage }), messageIds, {
			concurrency: 4,
			bytesInFlight: 300_000,
		});

		assert.deepEqual(result.syncedMessageIds, messageIds);
		assert.equal(peak(), 1);
	});

	it("lets one body through when it alone exceeds the byte budget", async () => {
		const messageIds = await arriveBatch(2, "oversized", "x".repeat(10_000));

		const result = await sync(bodySync(), messageIds, {
			concurrency: 4,
			bytesInFlight: 1,
		});

		assert.deepEqual(result.syncedMessageIds, messageIds);
	});
});
