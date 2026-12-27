import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	type AccountItem,
	DEFAULT_SPAM_PIPELINE,
	type FilterTestItem,
	type MailboxItem,
	type SpamPipeline,
} from "@remit/data-ports";
import {
	type ClassificationDeploymentDefault,
	classificationUsageName,
	utcDateOf,
} from "@remit/data-ports/classification-presets";
import { deriveAddressId } from "@remit/data-ports/id";
import {
	AccountAuthType,
	AccountSettingName,
	ClassificationLabel,
	ClassificationPresetId,
	FilterScope,
	MessageClassificationState,
	OutsideClassificationAnswer,
	PlacementAction,
	PlacementConfidence,
	SenderTrust,
} from "@remit/domain-enums";
import type { ListedProvider, ProviderList } from "@remit/mail-oauth-service";
import { googleProvider } from "@remit/provider-google";
import {
	createSecretsService,
	serializeEncryptedPayload,
} from "@remit/secrets-service";
import type { StorageService } from "@remit/storage-service";
import { BodySyncService } from "./body-sync.js";
import {
	CLASSIFIER_LABELS,
	outsideClassificationName,
} from "./classifier/index.js";
import { PlacementMoveService } from "./placement-move.js";
import { readSenderPlacement } from "./sender-placement.js";
import { SyncWarningService } from "./sync-warning.js";
import {
	classifierDecision as decision,
	saveClassifierProvider,
	classifierSecrets as secrets,
} from "./test-helpers/classifier-stub.js";
import { eml, FakeImapServer } from "./test-helpers/fake-imap.js";
import {
	closedPortBaseUrl,
	type StubHttpServer,
	type StubReply,
	startStubHttpServer,
} from "./test-helpers/stub-http-server.js";
import {
	messageAtUid,
	openStore,
	type RecordingQueue,
	recordingQueue,
	rescanServiceFor,
	type Store,
	seedAccount,
	seedMailbox,
	silentLog,
	spamConfigFor,
	syncFolder,
} from "./test-helpers/test-store.js";

const otherSecrets = createSecretsService({
	generateDataKey: async () => {
		const key = randomBytes(32);
		return { plaintext: key, encrypted: key };
	},
	decryptDataKey: async (encrypted) => encrypted,
});

const listed = (key: string, needsConsent: boolean) =>
	({
		provider: { key, outsideClassificationNeedsConsent: needsConsent },
	}) as ListedProvider;
const providers = async () => [listed("asks", true), listed("free", false)];

const BROKEN_SETTINGS = [
	{
		name: "a preset id the code does not know",
		break: () =>
			upsert(AccountSettingName.ClassificationPresetId, {
				kind: "String",
				value: "RetiredPreset",
			}),
		warning:
			"Stored classification preset is unknown; using the built-in rules",
	},
	{
		name: "an api key that does not decrypt",
		break: async () =>
			upsert(AccountSettingName.ClassificationApiKey, {
				kind: "Map",
				value: {
					...serializeEncryptedPayload(await otherSecrets.encrypt("sk-other")),
				},
			}),
		warning:
			"Classification api key does not decrypt; using the built-in rules",
	},
];

const SHOP = eml(
	{
		From: "Shop <deals@shop.example>",
		Subject: "Half price this weekend",
		"List-Unsubscribe": "<https://shop.example/unsub>",
	},
	"Everything must go.",
);

const COLLEAGUE = eml(
	{ From: "Alex <alex@example.com>", Subject: "Contract due today" },
	"Can you sign the contract before five?",
);

interface World {
	store: Store;
	storage: StorageService;
	imap: FakeImapServer;
	queue: RecordingQueue;
	account: AccountItem;
	inbox: MailboxItem;
	junk: MailboxItem;
	provider: StubHttpServer;
	reply: StubReply;
	warnings: string[];
	classificationDefault: ClassificationDeploymentDefault;
}

let world: World;

beforeEach(async () => {
	const store = await openStore();
	const account = await seedAccount(store, { imapHost: "imap.gmail.com" });
	const imap = new FakeImapServer();
	imap.host = account.imapHost;
	for (const path of ["INBOX", "Junk"]) imap.addFolder(path);
	const inbox = await seedMailbox(store, account, "INBOX");
	const junk = await seedMailbox(store, account, "Junk", {
		specialUse: "Junk",
	});
	for (const mailbox of [inbox, junk]) {
		await store.mailbox.update(account.accountId, mailbox.mailboxId, {
			initialSyncCompletedAt: 1,
		});
	}
	world = {
		store,
		storage: store.storage(),
		imap,
		queue: recordingQueue(),
		account,
		inbox,
		junk,
		provider: await startStubHttpServer(() => world.reply),
		reply: { status: 500, body: "{}" },
		warnings: [],
		classificationDefault: { state: "None" },
	};
});

afterEach(async () => {
	await world.provider.close();
	await world.store.close();
});

const upsert = (
	name: string,
	value: Parameters<Store["accountSetting"]["upsert"]>[0]["value"],
) =>
	world.store.accountSetting.upsert({
		accountConfigId: world.account.accountConfigId,
		name,
		value,
	});

const saveProvider = (
	baseUrl: string = world.provider.baseUrl,
	enabled = true,
): Promise<void> =>
	saveClassifierProvider(
		world.store.accountSetting,
		world.account.accountConfigId,
		baseUrl,
		enabled,
	);

const bodySync = (
	classifier = true,
	filters = false,
	spamPipeline: SpamPipeline = DEFAULT_SPAM_PIPELINE,
	placement = true,
	spamProviders: ProviderList = async () => [],
): BodySyncService => {
	const { store } = world;
	const placementMoveService = new PlacementMoveService({
		messageService: store.message,
		markerService: store.placementMove,
		addressService: store.address,
		mailboxSpecialUseService: store.mailboxSpecialUse,
		mailboxService: store.mailbox,
		queue: world.queue,
	});
	return new BodySyncService(
		store.message,
		world.storage,
		store.threadMessage,
		store.address,
		store.mailboxSpecialUse,
		store.envelope,
		new SyncWarningService(store.syncWarning),
		{ ...spamConfigFor(store), spamPipeline, providers: spamProviders },
		Number.POSITIVE_INFINITY,
		silentLog,
		placement
			? {
					mailboxSpecialUseService: store.mailboxSpecialUse,
					placementMoveService,
					junkRescueService: store.junkRescue,
				}
			: undefined,
		filters
			? {
					filterService: store.filter,
					messageLabelService: store.messageLabel,
					mailboxService: store.mailbox,
					labelMailboxService: store.labelMailbox,
					placementMoveService,
				}
			: undefined,
		undefined,
		undefined,
		undefined,
		classifier
			? {
					account: store.account,
					providers,
					accountSetting: store.accountSetting,
					accountConfig: store.accountConfig,
					getClassificationDefault: async () => world.classificationDefault,
					secrets,
					labelService: store.label,
					messageLabelService: store.messageLabel,
					logger: { warn: (_obj, msg) => world.warnings.push(msg) },
				}
			: undefined,
	);
};

const arrive = async (
	raw: Buffer,
	internalDate: Date = new Date(Date.now() + 60_000),
	mailbox: MailboxItem = world.inbox,
): Promise<string> => {
	const uid = world.imap.deliver(mailbox.fullPath, raw, { internalDate });
	await syncFolder(world.store, world.account, mailbox, world.imap);
	return (await messageAtUid(world.store, mailbox, uid)).messageId;
};

const sync = async (
	service: BodySyncService,
	messageIds: string[],
	mailbox: MailboxItem = world.inbox,
) =>
	service.syncBodies(
		messageIds,
		world.account.accountId,
		world.account.accountConfigId,
		{
			mailboxId: mailbox.mailboxId,
			fullPath: mailbox.fullPath,
			placement: mailbox.mailboxId === world.junk.mailboxId ? "junk" : "inbox",
			uidValidity: mailbox.uidValidity,
			createdAt: mailbox.createdAt,
			initialSyncCompletedAt: (
				await world.store.mailbox.get(
					world.account.accountId,
					mailbox.mailboxId,
				)
			).initialSyncCompletedAt,
		},
		async () => world.imap.connection(),
		{
			force: false,
			concurrency: 1,
			bytesInFlight: 64 * 1024 * 1024,
			isLastAttempt: true,
		},
	);

const subscribe = async (email: string): Promise<void> => {
	await flagSender(email, {});
	await world.store.address.incrementInboundCount(
		world.account.accountConfigId,
		deriveAddressId(world.account.accountConfigId, email),
		1,
	);
};

const flagSender = async (
	email: string,
	flags: Parameters<Store["address"]["updateAddress"]>[2]["flags"],
): Promise<void> => {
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

const builtInCategory = async (raw: Buffer) => {
	const messageId = await arrive(raw);
	await sync(bodySync(false), [messageId]);
	return (await world.store.message.get(messageId)).category;
};

const labelNames = async (messageId: string): Promise<string[]> => {
	const applied = await world.store.messageLabel.listByMessageId(messageId);
	const names: string[] = [];
	for (const row of applied) {
		const label = await world.store.label.get(
			world.account.accountConfigId,
			row.labelId,
		);
		names.push(label.name);
	}
	return names.sort();
};

describe("body sync with a saved classification provider", () => {
	it("writes what the built-in rules write when no provider is saved", async () => {
		const expected = await builtInCategory(SHOP);
		const messageId = await arrive(SHOP);

		await sync(bodySync(), [messageId]);

		const row = await world.store.message.get(messageId);
		assert.equal(world.provider.requests.length, 0);
		assert.equal(row.category, expected);
		assert.equal(row.classificationState, MessageClassificationState.Examined);
		assert.deepEqual(row.classifierScores, []);
	});

	it("makes no call while classification is switched off", async () => {
		await saveProvider(world.provider.baseUrl, false);
		const messageId = await arrive(SHOP);

		await sync(bodySync(), [messageId]);

		assert.equal(world.provider.requests.length, 0);
	});

	it("makes one call and sets the category in the one write", async () => {
		await saveProvider();
		world.reply = decision([[ClassificationLabel.Newsletter, 0.9]]);
		const messageId = await arrive(COLLEAGUE);

		const result = await sync(bodySync(), [messageId]);

		assert.equal(result.syncedCount, 1);
		assert.equal(world.provider.requests.length, 1);
		const row = await world.store.message.get(messageId);
		assert.equal(row.category, "newsletter");
		assert.equal(row.classificationState, MessageClassificationState.Examined);
		const threads = await world.store.threadMessage.findAllByMessageId(
			world.account.accountConfigId,
			messageId,
		);
		assert.equal(threads[0].category, "newsletter");
		const sent = world.provider.requests[0].body;
		assert.match(sent, /Contract due today/);
		assert.match(sent, /sign the contract/);
	});

	for (const { name, headers, line } of [
		{
			name: "the provider's results beside a forged header",
			headers: [
				"Authentication-Results: mx.example.com; dmarc=pass",
				"Authentication-Results: mx.google.com; dmarc=fail; spf=pass",
			],
			line: ["Authentication-Results: dmarc=fail; spf=pass"],
		},
		{
			name: "no results when the only header is forged",
			headers: ["Authentication-Results: mx.example.com; dmarc=pass"],
			line: [],
		},
	]) {
		it(`sends ${name}`, async () => {
			await saveProvider();
			world.reply = decision([[ClassificationLabel.Personal, 0.9]]);
			const messageId = await arrive(
				Buffer.from(
					[
						...headers,
						"From: Alex <alex@example.com>",
						"Subject: Contract due today",
						"",
						"Please sign the contract.",
					].join("\r\n"),
				),
			);

			await sync(bodySync(), [messageId]);

			const [request] = world.provider.requests;
			const sent: string = JSON.parse(request?.body ?? "{}").state;
			assert.deepEqual(
				sent.split("\n").filter((l) => /authentication-results|mx\./i.test(l)),
				line,
			);
		});
	}

	it("stores every score with whether it was confident, and files cold outreach", async () => {
		await saveProvider();
		world.reply = decision([
			[ClassificationLabel.ColdOutreach, 0.9],
			[ClassificationLabel.Marketing, 0.69],
		]);
		const messageId = await arrive(COLLEAGUE);

		await sync(bodySync(), [messageId]);

		const row = await world.store.message.get(messageId);
		assert.equal(row.category, "coldOutreach");
		assert.equal(row.classifierScores.length, CLASSIFIER_LABELS.length);
		assert.deepEqual(
			row.classifierScores.filter((score) => score.confidence > 0),
			[
				{ label: "Marketing", confidence: 0.69, confident: false },
				{ label: "ColdOutreach", confidence: 0.9, confident: true },
			],
		);
	});

	it("skips mail that arrived before the provider was saved", async () => {
		await saveProvider();
		world.reply = decision([[ClassificationLabel.Newsletter, 0.9]]);
		const messageId = await arrive(COLLEAGUE, new Date(Date.now() - 60_000));

		await sync(bodySync(), [messageId]);

		assert.equal(world.provider.requests.length, 0);
	});

	it("skips mail from an account that has not finished its first sync", async () => {
		await world.store.mailbox.update(
			world.account.accountId,
			world.inbox.mailboxId,
			{ initialSyncCompletedAt: 0 },
		);
		await saveProvider();
		const messageId = await arrive(COLLEAGUE);

		await sync(bodySync(), [messageId]);

		assert.equal(world.provider.requests.length, 0);
	});

	for (const broken of BROKEN_SETTINGS) {
		it(`stores every message with the built-in result under ${broken.name}`, async () => {
			const expected = await builtInCategory(SHOP);
			await saveProvider();
			await broken.break();
			world.reply = decision([[ClassificationLabel.Spam, 0.95]]);
			const messageIds = [await arrive(SHOP), await arrive(SHOP)];

			const result = await sync(bodySync(), messageIds);

			assert.equal(result.syncedCount, 2);
			assert.deepEqual([...result.faults, ...result.failedMessageIds], []);
			assert.equal(world.provider.requests.length, 0);
			assert.deepEqual(world.warnings, [broken.warning]);
			for (const messageId of messageIds) {
				const row = await world.store.message.get(messageId);
				assert.equal(row.category, expected);
				assert.equal(
					row.classificationState,
					MessageClassificationState.Examined,
				);
				assert.equal(row.mailboxId, world.inbox.mailboxId);
			}
		});
	}

	it("stores the message with the built-in result while the provider is down", async () => {
		const expected = await builtInCategory(SHOP);
		await saveProvider(await closedPortBaseUrl());
		const messageId = await arrive(SHOP);

		const result = await sync(bodySync(), [messageId]);

		assert.equal(result.syncedCount, 1);
		assert.deepEqual([...result.faults, ...result.failedMessageIds], []);
		const row = await world.store.message.get(messageId);
		assert.equal(row.category, expected);
		assert.equal(row.classificationState, MessageClassificationState.Examined);
		assert.ok(row.bodyStorageKey);
		assert.deepEqual(world.warnings, ["classification provider call failed"]);
	});

	it("makes no call for a message handled during a failure once the provider recovers", async () => {
		world.reply = { status: 503, body: "{}" };
		await saveProvider();
		const messageId = await arrive(SHOP);
		await sync(bodySync(), [messageId]);
		world.reply = decision([[ClassificationLabel.Spam, 0.95]]);

		const second = await sync(bodySync(), [messageId]);

		assert.equal(second.skippedCount, 1);
		assert.equal(world.provider.requests.length, 1);
	});

	it("moves a spam answer to Junk with the built-in category over marketing", async () => {
		const expected = await builtInCategory(SHOP);
		await saveProvider();
		world.reply = decision([
			[ClassificationLabel.Spam, 0.75],
			[ClassificationLabel.Marketing, 0.25],
		]);
		const messageId = await arrive(SHOP);

		await sync(bodySync(), [messageId]);

		const row = await world.store.message.get(messageId);
		assert.equal(row.mailboxId, world.junk.mailboxId);
		assert.equal(row.movedByRemit, true);
		assert.equal(row.category, expected);
	});

	it("keeps a never-spam sender out of Junk", async () => {
		await saveProvider();
		await flagSender("deals@shop.example", {
			neverSpam: { value: true, setAt: 1 },
		});
		world.reply = decision([[ClassificationLabel.Spam, 0.95]]);
		const messageId = await arrive(SHOP);

		await sync(bodySync(), [messageId]);

		const row = await world.store.message.get(messageId);
		assert.equal(row.mailboxId, world.inbox.mailboxId);
	});

	it("applies the Priority label over a personal answer", async () => {
		await saveProvider();
		world.reply = decision([
			[ClassificationLabel.Priority, 0.72],
			[ClassificationLabel.Personal, 0.28],
		]);
		const messageId = await arrive(COLLEAGUE);

		await sync(bodySync(), [messageId]);

		assert.deepEqual(await labelNames(messageId), ["Priority"]);
	});

	it("lets the built-in result stand on a low-confidence answer", async () => {
		const expected = await builtInCategory(SHOP);
		await saveProvider();
		world.reply = decision([
			[ClassificationLabel.Spam, 0.6],
			[ClassificationLabel.Priority, 0.4],
		]);
		const messageId = await arrive(SHOP);

		await sync(bodySync(), [messageId]);

		const row = await world.store.message.get(messageId);
		assert.equal(world.provider.requests.length, 1);
		assert.equal(row.mailboxId, world.inbox.mailboxId);
		assert.equal(row.category, expected);
		assert.deepEqual(await labelNames(messageId), []);
	});
});

describe("body sync with a filter on the classifier's answer", () => {
	const fileUnder = async (
		test: FilterTestItem,
		folder: MailboxItem,
	): Promise<void> => {
		world.imap.addFolder(folder.fullPath);
		await world.store.filter.create({
			accountConfigId: world.account.accountConfigId,
			name: "rule",
			scope: FilterScope.Standing,
			rule: { version: 1, test },
			actionMailboxId: folder.mailboxId,
		});
	};

	it("consults the classifier first and moves on a confident label", async () => {
		await saveProvider();
		world.reply = decision([[ClassificationLabel.ColdOutreach, 0.9]]);
		const prospects = await seedMailbox(
			world.store,
			world.account,
			"Prospects",
		);
		await fileUnder(
			{ test: "classification", label: ClassificationLabel.ColdOutreach },
			prospects,
		);
		const messageId = await arrive(COLLEAGUE);

		await sync(bodySync(true, true), [messageId]);

		assert.equal(world.provider.requests.length, 1);
		const row = await world.store.message.get(messageId);
		assert.equal(row.filterMove?.destinationMailboxId, prospects.mailboxId);
	});

	it("leaves the classifier out when a filter without that test matched", async () => {
		await saveProvider();
		world.reply = decision([[ClassificationLabel.ColdOutreach, 0.9]]);
		const clients = await seedMailbox(world.store, world.account, "Clients");
		await fileUnder(
			{ test: "header", match: "Contains", header: "From", key: "alex" },
			clients,
		);
		const messageId = await arrive(COLLEAGUE);

		await sync(bodySync(true, true), [messageId]);

		assert.equal(world.provider.requests.length, 0);
		const row = await world.store.message.get(messageId);
		assert.equal(row.filterMove?.destinationMailboxId, clients.mailboxId);
	});

	it("fails the test while classification is switched off", async () => {
		await saveProvider(world.provider.baseUrl, false);
		const prospects = await seedMailbox(
			world.store,
			world.account,
			"Prospects",
		);
		await fileUnder(
			{ test: "classification", label: ClassificationLabel.ColdOutreach },
			prospects,
		);
		const messageId = await arrive(COLLEAGUE);

		await sync(bodySync(true, true), [messageId]);

		assert.equal(world.provider.requests.length, 0);
		assert.equal(
			(await world.store.message.get(messageId)).filterMove,
			undefined,
		);
	});
});

const PROVIDER_SPAM_HEADERS = {
	"X-Spam-Status": "Yes, score=7.1",
	"X-Spam-Flag": "YES",
	"X-SpamExperts-Class": "spam",
	"X-HalOne-Spam-Probability": "0.98",
};

const JUNK_NEWSLETTER = eml(
	{
		From: "Dutch Cycling Weekly <news@dutchcyclingweekly.nl>",
		Subject: "This week in cycling",
		"List-Unsubscribe": "<https://dutchcyclingweekly.nl/unsub>",
		"Authentication-Results": "mx.google.com; dmarc=pass",
		...PROVIDER_SPAM_HEADERS,
	},
	"Read about the spring classics.",
);

// Synthetic #1428 cases: newsletter headers/auth were not captured in the
// report. Assume List-Unsubscribe and DMARC pass, plus one earlier qualifying
// inbound (below the wellknown threshold); no outbound mail or trust flags.
// Keep the provider-spam headers from the original Junk regression fixtures.
const JAVASCRIPT_WEEKLY = eml(
	{
		From: "JavaScript Weekly <jsw@peterc.org>",
		Subject: "JavaScript Weekly",
		"List-Unsubscribe": "<https://peterc.org/unsubscribe>",
		"Authentication-Results": "mx.google.com; dmarc=pass",
		...PROVIDER_SPAM_HEADERS,
	},
	"This week in JavaScript.",
);

const NODE_WEEKLY = eml(
	{
		From: "Node Weekly <node@cooperpress.com>",
		Subject: "Node Weekly",
		"List-Unsubscribe": "<https://cooperpress.com/unsubscribe>",
		"Authentication-Results": "mx.google.com; dmarc=pass",
		...PROVIDER_SPAM_HEADERS,
	},
	"This week in Node.js.",
);

const NEWSLETTER_SENDER = "news@dutchcyclingweekly.nl";

const PITCH_SENDER = "growth.partner.88@gmail.com";

const JUNK_PITCH = eml(
	{
		From: `Dana <${PITCH_SENDER}>`,
		Subject: "Quick question about your website",
		"Authentication-Results": "mx.google.com; dmarc=pass",
		...PROVIDER_SPAM_HEADERS,
	},
	"I can get your site to page one of Google within 30 days. Interested?",
);

const JUNK_PHISHING = eml(
	{
		From: "Microsoft 365 <alert@micros0ft-secure-login.com>",
		Subject: "Your mailbox is full",
		"Authentication-Results": "mx.google.com; dmarc=fail",
		...PROVIDER_SPAM_HEADERS,
	},
	"Verify your account now: https://micros0ft-secure-login.com/verify",
);

const CALIBRATED: SpamPipeline = [
	{
		name: "Inline",
		thresholds: { state: "Set", cleanBelow: 0.4, spamAt: 0.9 },
	},
];

const assertMovedToInbox = async (messageId: string): Promise<void> => {
	const row = await world.store.message.get(messageId);
	assert.equal(row.mailboxId, world.inbox.mailboxId);
	assert.equal(row.movedByRemit, true);
	assert.equal(row.placementVerdict?.action, PlacementAction.MoveToInbox);
	assert.equal(row.placementVerdict?.fromPlacement, "junk");
};

const assertKeptInJunk = async (messageId: string): Promise<void> => {
	const row = await world.store.message.get(messageId);
	assert.equal(row.mailboxId, world.junk.mailboxId);
	assert.notEqual(row.movedByRemit, true);
	assert.equal(row.placementVerdict?.action, PlacementAction.MoveToJunk);
	assert.equal(row.placementVerdict?.fromPlacement, "junk");
};

const assertLeftInJunk = async (messageId: string): Promise<void> => {
	const row = await world.store.message.get(messageId);
	assert.equal(row.mailboxId, world.junk.mailboxId);
	assert.notEqual(row.movedByRemit, true);
};

describe("body sync judges a Junk arrival as an Inbox arrival", () => {
	it("JavaScript Weekly (447wlxiqd47a3z4tb1nfdi3a9): checks initial-sync Junk and moves the newsletter out", async () => {
		await subscribe("jsw@peterc.org");
		await world.store.mailbox.update(
			world.account.accountId,
			world.junk.mailboxId,
			{
				initialSyncCompletedAt: 0,
			},
		);
		const messageId = await arrive(JAVASCRIPT_WEEKLY, undefined, world.junk);
		assert.equal(
			(await world.store.message.get(messageId)).spamVerdict?.state,
			"NotChecked",
		);
		assert.equal(
			(
				await readSenderPlacement(
					world.store.address,
					world.account.accountConfigId,
					"jsw@peterc.org",
				)
			).senderTrust,
			SenderTrust.Unknown,
		);

		await sync(bodySync(false), [messageId], world.junk);

		await assertMovedToInbox(messageId);
		const row = await world.store.message.get(messageId);
		assert.deepEqual(row.spamVerdict, {
			state: "ScreenedOut",
			screen: { rule: "Newsletter" },
		});
		assert.equal(
			row.placementVerdict?.confidence,
			PlacementConfidence.Confident,
		);
		assert.deepEqual(row.placementVerdict?.reasons, ["spam=clean"]);
	});

	for (const [label, imapHost, writer] of [
		["the provider wrote no header", "imap.gmail.com", "mx.example.com"],
		[
			"the mail server is not a listed provider",
			"imap.example.com",
			"mx.google.com",
		],
	] as const) {
		it(`leaves a newsletter and a known sender in Junk when ${label}`, async () => {
			world.imap.host = imapHost;
			const known = "alex@example.com";
			await subscribe(NEWSLETTER_SENDER);
			await flagSender(known, {});
			await world.store.address.incrementOutboundCount(
				world.account.accountConfigId,
				deriveAddressId(world.account.accountConfigId, known),
				1,
			);
			const claimed = `${writer}; dmarc=pass`;
			const messageIds = [
				await arrive(
					eml({
						From: NEWSLETTER_SENDER,
						"List-Unsubscribe": "<https://example.com/unsub>",
						"Authentication-Results": claimed,
					}),
					undefined,
					world.junk,
				),
				await arrive(
					eml({ From: known, "Authentication-Results": claimed }),
					undefined,
					world.junk,
				),
			];

			await sync(bodySync(false), messageIds, world.junk);

			for (const messageId of messageIds) {
				await assertLeftInJunk(messageId);
				const row = await world.store.message.get(messageId);
				assert.equal(row.spamVerdict?.state, "Checked");
				assert.equal(row.authResult?.bodyOrigin?.imapHost, imapHost);
				assert.equal(row.authResult?.dmarc, undefined);
			}
		});
	}

	it("keeps an unknown sender in Junk while no spam judge called it clean", async () => {
		const messageId = await arrive(JUNK_NEWSLETTER, undefined, world.junk);

		await sync(bodySync(false), [messageId], world.junk);

		await assertLeftInJunk(messageId);
		const row = await world.store.message.get(messageId);
		assert.equal(row.spamVerdict?.state, "Checked");
	});

	it("keeps phishing in Junk", async () => {
		const messageId = await arrive(JUNK_PHISHING, undefined, world.junk);

		await sync(bodySync(false, false, CALIBRATED), [messageId], world.junk);

		await assertLeftInJunk(messageId);
	});

	it("JavaScript Weekly: qualifying newsletter history changes Unknown trust to Wellknown", async () => {
		const service = bodySync(false);
		for (let i = 0; i < 3; i++) {
			const messageId = await arrive(JAVASCRIPT_WEEKLY);
			await sync(service, [messageId]);
		}
		const sender = await readSenderPlacement(
			world.store.address,
			world.account.accountConfigId,
			"jsw@peterc.org",
		);
		assert.equal(sender.inboundCount, 3);
		assert.equal(sender.senderTrust, SenderTrust.Wellknown);
	});

	it("keeps a freemail pitch in Junk however often the sender writes there", async () => {
		const pitches: string[] = [];
		for (let i = 0; i < 4; i++) {
			pitches.push(await arrive(JUNK_PITCH, undefined, world.junk));
		}

		await sync(bodySync(false), pitches, world.junk);

		for (const messageId of pitches) await assertLeftInJunk(messageId);
		const sender = await world.store.address.getAddress(
			world.account.accountConfigId,
			deriveAddressId(world.account.accountConfigId, PITCH_SENDER),
		);
		assert.notEqual(sender?.flags?.wellknown?.value, true);
	});

	for (const filing of ["classifier", "filter", "filter-only"] as const) {
		it(`repeated Inbox-to-Junk ${filing} moves cannot establish newsletter trust`, async () => {
			const senderEmail = "bulk-spam@example.com";
			// A phisher can add list headers; DMARC none must not earn screening.
			const raw = eml(
				{
					From: senderEmail,
					"List-Unsubscribe": "<https://example.com/unsubscribe>",
					"Authentication-Results": "mx.google.com; dmarc=none",
				},
				"Claim your prize now.",
			);
			await saveProvider();
			world.reply = decision([[ClassificationLabel.Spam, 0.95]]);
			if (filing !== "classifier") {
				await world.store.filter.create({
					accountConfigId: world.account.accountConfigId,
					name: "File bulk spam in Junk",
					scope: FilterScope.Standing,
					rule: {
						version: 1,
						test: {
							test: "header",
							match: "Contains",
							header: "From",
							key: senderEmail,
						},
					},
					actionMailboxId: world.junk.mailboxId,
				});
			}
			const service = bodySync(
				true,
				filing !== "classifier",
				DEFAULT_SPAM_PIPELINE,
				filing !== "filter-only",
			);
			for (let i = 0; i < 4; i++) {
				const messageId = await arrive(raw);
				await sync(service, [messageId]);
				const row = await world.store.message.get(messageId);
				assert.equal(row.mailboxId, world.junk.mailboxId);
				assert.equal(row.movedByRemit, true);
			}
			const sender = await readSenderPlacement(
				world.store.address,
				world.account.accountConfigId,
				senderEmail,
			);
			assert.equal(sender.inboundCount, 0);
			assert.equal(sender.senderTrust, SenderTrust.Unknown);
		});
	}

	it("moves mail from a sender the owner wrote to out of Junk", async () => {
		await flagSender(NEWSLETTER_SENDER, {});
		await world.store.address.incrementOutboundCount(
			world.account.accountConfigId,
			deriveAddressId(world.account.accountConfigId, NEWSLETTER_SENDER),
			1,
		);
		const messageId = await arrive(JUNK_NEWSLETTER, undefined, world.junk);

		await sync(bodySync(false), [messageId], world.junk);

		await assertMovedToInbox(messageId);
	});

	it("moves an unknown sender out of Junk once a calibrated judge scores it clean", async () => {
		const messageId = await arrive(JUNK_NEWSLETTER, undefined, world.junk);

		await sync(bodySync(false, false, CALIBRATED), [messageId], world.junk);

		await assertMovedToInbox(messageId);
		const row = await world.store.message.get(messageId);
		assert.equal(row.spamVerdict?.state, "Checked");
	});

	it("moves to the Inbox when the classifier gives no answer", async () => {
		await subscribe(NEWSLETTER_SENDER);
		await saveProvider();
		world.reply = { status: 503, body: "{}" };
		const messageId = await arrive(JUNK_NEWSLETTER, undefined, world.junk);

		await sync(bodySync(), [messageId], world.junk);

		assert.equal(world.provider.requests.length, 1);
		await assertMovedToInbox(messageId);
	});

	for (const trust of ["vip", "wellknown"] as const) {
		it(`moves a ${trust} sender to the Inbox over a classifier Junk answer`, async () => {
			await saveProvider();
			await flagSender(NEWSLETTER_SENDER, {
				[trust]: { value: true, setAt: 1 },
			});
			world.reply = decision([[ClassificationLabel.Spam, 0.95]]);
			const messageId = await arrive(JUNK_NEWSLETTER, undefined, world.junk);

			await sync(bodySync(), [messageId], world.junk);

			assert.equal(world.provider.requests.length, 1);
			await assertMovedToInbox(messageId);
		});
	}

	it("Node Weekly (4vkcztyz50hjbisqz9ppvpx02): places ScreenedOut Newsletter backlog despite Unknown trust", async () => {
		await subscribe("node@cooperpress.com");
		assert.equal(
			(
				await readSenderPlacement(
					world.store.address,
					world.account.accountConfigId,
					"node@cooperpress.com",
				)
			).senderTrust,
			SenderTrust.Unknown,
		);
		const backlog = await arrive(
			NODE_WEEKLY,
			new Date(world.junk.createdAt - 60_000),
			world.junk,
		);
		const nextIssue = Buffer.concat([NODE_WEEKLY, Buffer.from(" Issue 2.")]);
		const arrival = await arrive(nextIssue, undefined, world.junk);

		await sync(bodySync(false), [backlog, arrival], world.junk);

		await assertMovedToInbox(backlog);
		await assertMovedToInbox(arrival);
		const row = await world.store.message.get(backlog);
		assert.deepEqual(row.spamVerdict, {
			state: "ScreenedOut",
			screen: { rule: "Newsletter" },
		});
		assert.deepEqual(row.placementVerdict?.reasons, ["spam=clean"]);
	});

	const placedInJunk = [
		{
			name: "a spam report",
			mark: (messageId: string) =>
				world.store.message.update(messageId, {
					spamReport: { reportedAt: 1 },
				}),
		},
		{
			name: "an earlier user move",
			mark: (messageId: string) =>
				world.store.message.transitionPlacement(
					messageId,
					{ mailboxId: world.junk.mailboxId },
					{ originalMailboxId: world.inbox.mailboxId },
				),
		},
		{
			name: "movedByRemit",
			mark: (messageId: string) =>
				world.store.message.update(messageId, { movedByRemit: true }),
		},
	];
	for (const placed of placedInJunk) {
		it(`leaves a Junk message with ${placed.name} in Junk`, async () => {
			const messageId = await arrive(JUNK_NEWSLETTER, undefined, world.junk);
			await placed.mark(messageId);

			await sync(bodySync(false), [messageId], world.junk);

			const row = await world.store.message.get(messageId);
			assert.equal(row.mailboxId, world.junk.mailboxId);
			assert.equal(row.placementVerdict, undefined);
		});
	}

	it("keeps a blocked sender in Junk", async () => {
		await flagSender(NEWSLETTER_SENDER, {
			blocked: { value: true, setAt: 1 },
		});
		const messageId = await arrive(JUNK_NEWSLETTER, undefined, world.junk);

		await sync(bodySync(false), [messageId], world.junk);

		await assertKeptInJunk(messageId);
	});

	it("keeps a classifier Phishing answer in Junk and never shows it the provider's verdict", async () => {
		await saveProvider();
		world.reply = decision([[ClassificationLabel.Phishing, 0.95]]);
		const messageId = await arrive(JUNK_NEWSLETTER, undefined, world.junk);

		await sync(bodySync(), [messageId], world.junk);

		await assertKeptInJunk(messageId);
		assert.equal(world.provider.requests.length, 1);
		assert.doesNotMatch(
			world.provider.requests[0].body,
			/x-spam|spamexperts|halone/i,
		);
	});
});

const today = (): string => utcDateOf(Date.now());

const yesterday = (): string => utcDateOf(Date.now() - 86_400_000);

const storeCalls = (accountId: string, date: string, calls: number) =>
	upsert(classificationUsageName(accountId), {
		kind: "DailyCount",
		value: { date, calls },
	});

const storedCalls = async (accountId: string) =>
	(
		await world.store.accountSetting.get(
			world.account.accountConfigId,
			classificationUsageName(accountId),
		)
	)?.value;

const syncOne = async (raw: Buffer): Promise<string> => {
	const messageId = await arrive(raw);
	await sync(bodySync(), [messageId]);
	return messageId;
};

describe("body sync under the daily classification limit", () => {
	it("classifies call 500 and gives call 501 the built-in result", async () => {
		const expected = await builtInCategory(COLLEAGUE);
		await saveProvider();
		world.reply = decision([[ClassificationLabel.Newsletter, 0.9]]);
		await storeCalls(world.account.accountId, today(), 499);

		const atLimit = await syncOne(COLLEAGUE);
		const overLimit = await syncOne(COLLEAGUE);

		assert.equal(world.provider.requests.length, 1);
		assert.equal(
			(await world.store.message.get(atLimit)).category,
			"newsletter",
		);
		const row = await world.store.message.get(overLimit);
		assert.equal(row.category, expected);
		assert.equal(row.classificationState, MessageClassificationState.Examined);
		assert.deepEqual(await storedCalls(world.account.accountId), {
			kind: "DailyCount",
			value: { date: today(), calls: 500 },
		});
	});

	it("keeps calling for an account while another sits at its limit", async () => {
		await saveProvider();
		world.reply = decision([[ClassificationLabel.Newsletter, 0.9]]);
		await storeCalls("1".repeat(25), today(), 500);

		const messageId = await syncOne(COLLEAGUE);

		assert.equal(world.provider.requests.length, 1);
		assert.equal(
			(await world.store.message.get(messageId)).category,
			"newsletter",
		);
	});

	it("resumes calls for new mail once the limit is raised, and leaves capped mail as it was", async () => {
		const expected = await builtInCategory(COLLEAGUE);
		await saveProvider();
		world.reply = decision([[ClassificationLabel.Newsletter, 0.9]]);
		await storeCalls(world.account.accountId, today(), 500);
		const capped = await syncOne(COLLEAGUE);
		assert.equal(world.provider.requests.length, 0);

		await upsert(AccountSettingName.ClassificationDailyLimit, {
			kind: "Number",
			value: 501,
		});
		const resumed = await syncOne(COLLEAGUE);
		const again = await sync(bodySync(), [capped]);

		assert.equal(world.provider.requests.length, 1);
		assert.equal(
			(await world.store.message.get(resumed)).category,
			"newsletter",
		);
		assert.equal(again.skippedCount, 1);
		assert.equal((await world.store.message.get(capped)).category, expected);
	});

	it("starts a new day at zero calls", async () => {
		await saveProvider();
		world.reply = decision([[ClassificationLabel.Newsletter, 0.9]]);
		await storeCalls(world.account.accountId, yesterday(), 500);

		const messageId = await syncOne(COLLEAGUE);

		assert.equal(world.provider.requests.length, 1);
		assert.equal(
			(await world.store.message.get(messageId)).category,
			"newsletter",
		);
		assert.deepEqual(await storedCalls(world.account.accountId), {
			kind: "DailyCount",
			value: { date: today(), calls: 1 },
		});
	});
});

const DEPLOYMENT_KEY = "sk-deployment-key";

const deployJev = (): void => {
	world.classificationDefault = {
		state: "Configured",
		presetId: ClassificationPresetId.Jev,
		model: "jev-deployment",
		baseUrl: world.provider.baseUrl,
		apiKey: DEPLOYMENT_KEY,
		enabled: true,
		dailyLimit: 500,
	};
};

const sentModel = (index = 0): unknown =>
	JSON.parse(world.provider.requests[index].body).model;

describe("body sync on the deployment classification default", () => {
	it("classifies new mail for an account config with no rows", async () => {
		deployJev();
		world.reply = decision([[ClassificationLabel.Newsletter, 0.9]]);

		const messageId = await syncOne(COLLEAGUE);

		assert.equal(world.provider.requests.length, 1);
		assert.equal(
			world.provider.requests[0].headers.authorization,
			`Bearer ${DEPLOYMENT_KEY}`,
		);
		assert.equal(sentModel(), "jev-deployment");
		assert.equal(
			(await world.store.message.get(messageId)).category,
			"newsletter",
		);
	});

	it("skips mail that arrived before the account config was created", async () => {
		deployJev();
		world.reply = decision([[ClassificationLabel.Newsletter, 0.9]]);
		const messageId = await arrive(COLLEAGUE, new Date(Date.now() - 60_000));

		await sync(bodySync(), [messageId]);

		assert.equal(world.provider.requests.length, 0);
	});

	it("sends a saved key over the deployment key", async () => {
		deployJev();
		world.reply = decision([[ClassificationLabel.Newsletter, 0.9]]);
		await upsert(AccountSettingName.ClassificationApiKey, {
			kind: "Map",
			value: {
				...serializeEncryptedPayload(await secrets.encrypt("sk-saved-key")),
				baseUrl: world.provider.baseUrl,
			},
		});

		await syncOne(COLLEAGUE);

		assert.equal(
			world.provider.requests[0].headers.authorization,
			"Bearer sk-saved-key",
		);
	});

	it("sends a saved model over the deployment model", async () => {
		deployJev();
		world.reply = decision([[ClassificationLabel.Newsletter, 0.9]]);
		await upsert(AccountSettingName.ClassificationModel, {
			kind: "String",
			value: "jev-saved",
		});

		await syncOne(COLLEAGUE);

		assert.equal(sentModel(), "jev-saved");
	});

	it("stops at a saved daily limit below the deployment limit", async () => {
		deployJev();
		world.reply = decision([[ClassificationLabel.Newsletter, 0.9]]);
		await upsert(AccountSettingName.ClassificationDailyLimit, {
			kind: "Number",
			value: 1,
		});
		await storeCalls(world.account.accountId, today(), 1);

		await syncOne(COLLEAGUE);

		assert.equal(world.provider.requests.length, 0);
	});

	it("makes no call when the saved switch is off", async () => {
		deployJev();
		world.reply = decision([[ClassificationLabel.Newsletter, 0.9]]);
		await upsert(AccountSettingName.ClassificationEnabled, {
			kind: "Boolean",
			value: false,
		});

		await syncOne(COLLEAGUE);

		assert.equal(world.provider.requests.length, 0);
	});
});

describe("a rescan of mail that Gmail's Spam folder would have deleted", () => {
	const gmail: ProviderList = async () => [googleProvider({})];

	const answer = (label: keyof typeof ClassificationLabel) => {
		world.reply = decision([[ClassificationLabel[label], 0.95]]);
	};

	const keptAs = async (label: "Spam" | "Phishing"): Promise<string> => {
		await saveProvider();
		answer(label);
		const messageId = await arrive(SHOP);
		await sync(bodySync(true, false, DEFAULT_SPAM_PIPELINE, true, gmail), [
			messageId,
		]);
		const row = await world.store.message.get(messageId);
		assert.equal(row.mailboxId, world.inbox.mailboxId);
		assert.equal(row.placementVerdict?.dryRun, true);
		assert.deepEqual(await labelNames(messageId), [label]);
		return messageId;
	};

	const refile = async (messageId: string, folder: MailboxItem) => {
		const { status, mailboxId, uid } = await world.store.message.get(messageId);
		await world.store.message.transitionPlacement(
			messageId,
			{ status, mailboxId, uid },
			{ status, mailboxId: folder.mailboxId, uid },
		);
	};

	const rescan = async (
		messageId: string,
		move: boolean,
		spamPipeline = DEFAULT_SPAM_PIPELINE,
	) => {
		const { store, storage, queue, account } = world;
		const { successful } = await rescanServiceFor(store, storage, queue, {
			...spamConfigFor(store),
			spamPipeline,
			providers: gmail,
		}).rescan(account, { messageIds: [messageId], move });
		assert.equal(successful.length, 1);
		return successful[0].moved;
	};

	for (const move of [true, false]) {
		it(`keeps the label while the answer is spam, with move ${move}`, async () => {
			const messageId = await keptAs("Spam");

			assert.equal(await rescan(messageId, move), false);

			assert.deepEqual(await labelNames(messageId), ["Spam"]);
		});

		it(`takes the label and the record off when it clears the mail, with move ${move}`, async () => {
			const messageId = await keptAs("Spam");
			answer("Marketing");

			await rescan(messageId, move);

			assert.deepEqual(await labelNames(messageId), []);
			assert.equal(
				(await world.store.message.get(messageId)).placementVerdict,
				undefined,
			);
		});
	}

	it("keeps the label on spam that the person archived", async () => {
		const messageId = await keptAs("Spam");
		await refile(
			messageId,
			await seedMailbox(world.store, world.account, "Archive"),
		);

		await rescan(messageId, true);

		assert.deepEqual(await labelNames(messageId), ["Spam"]);
	});

	it("keeps the label when nobody was asked", async () => {
		const messageId = await keptAs("Spam");
		await saveProvider(world.provider.baseUrl, false);

		await rescan(messageId, true);

		assert.deepEqual(await labelNames(messageId), ["Spam"]);
	});

	it("keeps the label when the spam check failed", async () => {
		const messageId = await keptAs("Spam");
		answer("Marketing");

		await rescan(messageId, true, [
			{ name: "Rspamd", url: await closedPortBaseUrl() },
		]);

		const row = await world.store.message.get(messageId);
		assert.equal(row.spamVerdict?.state, "Failed");
		assert.equal(row.placementVerdict?.dryRun, true);
		assert.deepEqual(await labelNames(messageId), ["Spam"]);
	});

	it("records the move when it brings the mail back from Spam", async () => {
		const messageId = await keptAs("Spam");
		await refile(messageId, world.junk);
		await flagSender("deals@shop.example", { vip: { value: true, setAt: 1 } });
		answer("Marketing");

		await rescan(messageId, true);

		await assertMovedToInbox(messageId);
		assert.deepEqual(await labelNames(messageId), []);
	});

	it("takes off the label of another kind than the last verdict", async () => {
		const messageId = await keptAs("Phishing");
		answer("Spam");
		await rescan(messageId, false);
		assert.deepEqual(await labelNames(messageId), ["Phishing"]);

		answer("Marketing");
		await rescan(messageId, true);

		assert.deepEqual(await labelNames(messageId), []);
	});
});

describe("mail of an account whose provider asks for a yes to the service", () => {
	const JUDGED_BY_MODEL: SpamPipeline = [
		{ name: "Inline", thresholds: { state: "Set", cleanBelow: 0, spamAt: 1 } },
		{ name: "Model", thresholds: { state: "Set", cleanBelow: 0, spamAt: 1 } },
	];
	const { Allowed, Refused } = OutsideClassificationAnswer;

	const signInWith = (
		provider: string,
		authType: AccountItem["authType"] = AccountAuthType.Oauth,
	) =>
		world.store.account.update(world.account.accountId, { authType, provider });

	const answer = (
		given: (typeof OutsideClassificationAnswer)[keyof typeof OutsideClassificationAnswer],
		baseUrl: string = world.provider.baseUrl,
		accountId: string = world.account.accountId,
	) =>
		upsert(outsideClassificationName(accountId), {
			kind: "Map",
			value: { answer: given, baseUrl },
		});

	/** How often the service was called when a mail came in, and when it was checked again. */
	const calls = async (): Promise<{ arrival: number; rescan: number }> => {
		const { requests } = world.provider;
		const before = requests.length;
		const messageId = await arrive(COLLEAGUE);
		await sync(bodySync(true, false, JUDGED_BY_MODEL), [messageId]);
		const arrival = requests.length - before;
		await rescanServiceFor(
			world.store,
			world.store.storage(),
			world.queue,
			{ ...spamConfigFor(world.store), spamPipeline: JUDGED_BY_MODEL },
			providers,
		).rescan(world.account, { messageIds: [messageId], move: false });
		return { arrival, rescan: requests.length - before - arrival };
	};
	const NONE = { arrival: 0, rescan: 0 };
	/** One for the category and one for the spam model. */
	const BOTH = { arrival: 2, rescan: 2 };

	beforeEach(async () => {
		await saveProvider();
		world.reply = decision([[ClassificationLabel.Personal, 0.9]]);
	});

	it("goes nowhere before the person answered, and gets the built-in category", async () => {
		await signInWith("asks");
		const expected = await builtInCategory(SHOP);

		assert.deepEqual(await calls(), NONE);
		const messageId = await arrive(SHOP);
		await sync(bodySync(), [messageId]);
		assert.equal((await world.store.message.get(messageId)).category, expected);
		assert.equal(world.provider.requests.length, 0);
	});

	it("goes to the service after a yes, and no longer after a no", async () => {
		await signInWith("asks");
		await answer(Allowed);
		assert.deepEqual(await calls(), BOTH);

		await answer(Refused);
		assert.deepEqual(await calls(), NONE);
	});

	it("takes no yes of another account", async () => {
		await signInWith("asks");
		await answer(Allowed, world.provider.baseUrl, "another-account");

		assert.deepEqual(await calls(), NONE);
	});

	it("waits for a new yes when the person sets another address", async () => {
		await signInWith("asks");
		await saveProvider("https://before.example");
		await answer(Allowed, "https://before.example");
		await saveProvider();

		assert.deepEqual(await calls(), NONE);
	});

	it("waits for a new yes when the operator sets another address", async () => {
		await signInWith("asks");
		for (const name of [
			AccountSettingName.ClassificationPresetId,
			AccountSettingName.ClassificationBaseUrl,
			AccountSettingName.ClassificationApiKey,
		]) {
			await world.store.accountSetting.delete(
				world.account.accountConfigId,
				name,
			);
		}
		world.classificationDefault = {
			state: "Configured",
			presetId: ClassificationPresetId.Jev,
			model: "jev-deployment",
			baseUrl: world.provider.baseUrl,
			apiKey: "sk-deployment",
			enabled: true,
			dailyLimit: 10,
		};
		const arriveAndCount = async () => {
			await sync(bodySync(), [await arrive(COLLEAGUE)]);
			return world.provider.requests.length;
		};

		await answer(Allowed, "https://before.example");
		assert.equal(await arriveAndCount(), 0);
		await answer(Allowed);
		assert.equal(await arriveAndCount(), 1);
	});

	for (const [name, provider, authType] of [
		["an app password", "", AccountAuthType.Password],
		[
			"an app password and a calendar sign-in",
			"asks",
			AccountAuthType.Password,
		],
		["a provider that doesn't ask", "free", AccountAuthType.Oauth],
	] as const) {
		it(`goes to the service without a question for an account with ${name}`, async () => {
			await signInWith(provider, authType);

			assert.deepEqual(await calls(), BOTH);
		});
	}
});
