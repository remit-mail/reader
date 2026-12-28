import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
	type AccountItem,
	FILTER_NO_ACTION,
	type FilterItem,
	type FilterTestItem,
	filterRuleFromClauses,
} from "@remit/data-ports";
import {
	AccountAuthType,
	ConnectionState,
	FilterClauseField,
	FilterDisabledReason,
	FilterMatchOperator,
	FilterScope,
	FilterState,
} from "@remit/domain-enums";
import { getDomain } from "tldts";
import {
	moverFor,
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
} from "../test-helpers/test-store.js";
import { FilterPipeline } from "./pipeline.js";
import type { FilterMessage } from "./rule.js";

const ACCOUNT = "cfg-1";

let store: Store;
let account: AccountItem;
let archive: string;
let projects: string;

beforeEach(async () => {
	store = await openStore();
	account = await seedAccount(store, { accountConfigId: ACCOUNT });
	archive = (await seedMailbox(store, account, "Archive")).mailboxId;
	projects = (await seedMailbox(store, account, "Projects")).mailboxId;
});

afterEach(async () => {
	mock.timers.reset();
	await store.close();
});

const fromGithub: FilterMessage = {
	from: "npm@github.com",
	fromName: "npm",
	subject: "A new version of left-pad is available",
	text: "body",
	listId: "",
	classifierScores: [],
};

const senders = (actionMailboxId: string) =>
	store.filter.create({
		accountConfigId: ACCOUNT,
		name: "rule",
		scope: FilterScope.Standing,
		rule: filterRuleFromClauses({
			matchOperator: FilterMatchOperator.Or,
			literalClauses: [
				{ field: FilterClauseField.From, value: "npm@github.com" },
				{ field: FilterClauseField.From, value: "notifications@github.com" },
			],
		}),
		actionMailboxId,
	});

const pipeline = () =>
	new FilterPipeline(
		{
			filterService: store.filter,
			messageLabelService: store.messageLabel,
			mailboxService: store.mailbox,
			labelMailboxService: store.labelMailbox,
			moveMails: moverFor(store),
		},
		{ info: () => {}, error: () => {} },
	);

const evaluate = async (accountId: string, msg: FilterMessage) => {
	const filters = pipeline();
	const active = await store.filter.listByAccountAndState(
		ACCOUNT,
		FilterState.Active,
	);
	return filters.decide(await filters.prepare(ACCOUNT, accountId, active), msg);
};

describe("FilterPipeline over literal filters", () => {
	it("resolves the move for a matching sender", async () => {
		const filter = await senders(archive);

		const decision = await evaluate(account.accountId, fromGithub);

		assert.deepEqual(decision.move, {
			destinationMailboxId: archive,
			filterId: filter.filterId,
		});
	});

	it("resolves nothing for a sender no clause names", async () => {
		await senders(archive);

		const decision = await evaluate(account.accountId, {
			...fromGithub,
			from: "hello@stripe.com",
		});

		assert.equal(decision.move, undefined);
		assert.deepEqual(decision.labels, []);
	});

	it("gives a contested message to the more recently changed action", async () => {
		mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
		await senders(archive);
		mock.timers.setTime(9_000_000);
		const rival = await senders(projects);

		const decision = await evaluate(account.accountId, fromGithub);

		assert.deepEqual(decision.move, {
			destinationMailboxId: projects,
			filterId: rival.filterId,
		});
	});
});

describe("FilterPipeline over a filter with no rules", () => {
	it("resolves nothing, so the filter does not file every message", async () => {
		await store.filter.create({
			accountConfigId: ACCOUNT,
			name: "Notifications npm",
			scope: FilterScope.Standing,
			rule: filterRuleFromClauses({
				matchOperator: FilterMatchOperator.And,
				literalClauses: [],
			}),
			actionMailboxId: archive,
		});

		assert.deepEqual(await evaluate(account.accountId, fromGithub), {
			labels: [],
		});
	});
});

describe("FilterPipeline scopes a filter to its folder's account", () => {
	it("leaves another account's mail alone, as if the filter had not matched", async () => {
		const sibling = await store.account.create({
			accountConfigId: ACCOUNT,
			username: "me-too@example.com",
			email: "me-too@example.com",
			authType: AccountAuthType.Password,
			passwordHash: '{"ciphertext":"x"}',
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: ConnectionState.Authenticated,
		});
		const travel = await seedMailbox(store, sibling, "Travel");
		const filter = await senders(travel.mailboxId);

		const mine = await evaluate(account.accountId, fromGithub);
		const theirs = await evaluate(sibling.accountId, fromGithub);

		assert.deepEqual(mine, { labels: [] });
		assert.deepEqual(theirs.move, {
			destinationMailboxId: travel.mailboxId,
			filterId: filter.filterId,
		});
		assert.equal(
			(await store.filter.get(ACCOUNT, filter.filterId)).state,
			"Active",
		);
	});

	it("turns the filter off when no account holds its folder any more", async () => {
		const filter = await senders("mbx-gone");

		const decision = await evaluate(account.accountId, fromGithub);

		assert.deepEqual(decision, { labels: [] });
		const stored = await store.filter.get(ACCOUNT, filter.filterId);
		assert.equal(stored.state, "Disabled");
		assert.equal(stored.disabledReason, "FolderMissing");
	});
});

describe("FilterPipeline moves a cross-account filter into the label's folder", () => {
	const labelFilter = (actionLabelId: string) =>
		store.filter.create({
			accountConfigId: ACCOUNT,
			name: "rule",
			scope: FilterScope.Standing,
			rule: filterRuleFromClauses({
				matchOperator: FilterMatchOperator.Or,
				literalClauses: [
					{ field: FilterClauseField.From, value: "npm@github.com" },
				],
			}),
			actionLabelId,
		});

	const sibling = (email: string) =>
		store.account.create({
			accountConfigId: ACCOUNT,
			username: email,
			email,
			authType: AccountAuthType.Password,
			passwordHash: '{"ciphertext":"x"}',
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: ConnectionState.Authenticated,
		});

	it("moves within each account and skips one whose folder is pending or missing", async () => {
		const pending = await sibling("me-too@example.com");
		const missing = await sibling("third@example.com");
		const label = await store.label.create({
			accountConfigId: ACCOUNT,
			name: "Builds",
		});
		const mine = await seedMailbox(store, account, "INBOX/abcdq_remit/Builds");
		const theirs = await seedMailbox(
			store,
			pending,
			"INBOX/abcdq_remit/Builds",
			{ overrides: { syncStatus: "pending" } },
		);
		await store.labelMailbox.put({
			labelId: label.labelId,
			accountId: account.accountId,
			mailboxId: mine.mailboxId,
		});
		await store.labelMailbox.put({
			labelId: label.labelId,
			accountId: pending.accountId,
			mailboxId: theirs.mailboxId,
		});
		const filter = await labelFilter(label.labelId);

		assert.deepEqual(await evaluate(account.accountId, fromGithub), {
			labels: [{ labelId: label.labelId, filterId: filter.filterId }],
			move: { destinationMailboxId: mine.mailboxId, filterId: filter.filterId },
		});
		assert.deepEqual(await evaluate(pending.accountId, fromGithub), {
			labels: [],
		});
		assert.deepEqual(await evaluate(missing.accountId, fromGithub), {
			labels: [],
		});
	});

	it("only tags with a label that has no folders", async () => {
		const label = await store.label.create({
			accountConfigId: ACCOUNT,
			name: "Builds",
		});
		const filter = await labelFilter(label.labelId);

		assert.deepEqual(await evaluate(account.accountId, fromGithub), {
			labels: [{ labelId: label.labelId, filterId: filter.filterId }],
		});
	});
});

describe("FilterPipeline.decide by priority and stop", () => {
	const github = filterRuleFromClauses({
		matchOperator: FilterMatchOperator.And,
		literalClauses: [{ field: FilterClauseField.From, value: "github.com" }],
	});

	const filter = (
		filterId: string,
		over: Partial<FilterItem> = {},
	): FilterItem => ({
		filterId,
		accountConfigId: ACCOUNT,
		name: filterId,
		scope: FilterScope.Standing,
		state: FilterState.Active,
		disabledReason: FilterDisabledReason.None,
		ruleChangedAt: 1,
		actionChangedAt: 1,
		rule: github,
		priority: 0,
		stop: false,
		actionLabelId: FILTER_NO_ACTION,
		actionMailboxId: FILTER_NO_ACTION,
		createdAt: 1,
		updatedAt: 1,
		...over,
	});

	const decide = async (filters: FilterItem[]) =>
		pipeline().decide(
			{ filters, getDomain, labelFolders: new Map() },
			fromGithub,
		);

	it("gives the move to the lower priority before the newer action", async () => {
		const decision = await decide([
			filter("newer", { actionChangedAt: 9, actionMailboxId: projects }),
			filter("first", { priority: -1, actionMailboxId: archive }),
		]);

		assert.deepEqual(decision.move, {
			destinationMailboxId: archive,
			filterId: "first",
		});
	});

	it("keeps labels adding up while the first move wins", async () => {
		const decision = await decide([
			filter("a", { actionLabelId: "lbl-a", actionMailboxId: archive }),
			filter("b", {
				priority: 1,
				actionLabelId: "lbl-b",
				actionMailboxId: projects,
			}),
		]);

		assert.deepEqual(decision, {
			labels: [
				{ labelId: "lbl-a", filterId: "a" },
				{ labelId: "lbl-b", filterId: "b" },
			],
			move: { destinationMailboxId: archive, filterId: "a" },
		});
	});

	it("stops after a matching filter's own label, before a later move", async () => {
		const decision = await decide([
			filter("label", { actionLabelId: "lbl-a", stop: true }),
			filter("move", { priority: 1, actionMailboxId: projects }),
		]);

		assert.deepEqual(decision, {
			labels: [{ labelId: "lbl-a", filterId: "label" }],
		});
	});

	it("does not stop on a filter that did not match", async () => {
		const decision = await decide([
			filter("other", {
				stop: true,
				actionLabelId: "lbl-a",
				rule: filterRuleFromClauses({
					matchOperator: FilterMatchOperator.And,
					literalClauses: [
						{ field: FilterClauseField.From, value: "stripe.com" },
					],
				}),
			}),
			filter("move", { priority: 1, actionMailboxId: projects }),
		]);

		assert.deepEqual(decision, {
			labels: [],
			move: { destinationMailboxId: projects, filterId: "move" },
		});
	});
});

describe("FilterPipeline.decide before the text of the mail is there", () => {
	const { text, classifierScores, ...headers } = fromGithub;
	const sender: FilterTestItem = {
		test: "header",
		match: "Contains",
		header: "From",
		key: "github.com",
	};
	const inText: FilterTestItem = { test: "hasWords", words: ["body"] };
	const filter = (
		filterId: string,
		test: FilterTestItem,
		over: Partial<FilterItem>,
	): FilterItem => ({
		filterId,
		accountConfigId: ACCOUNT,
		name: filterId,
		scope: FilterScope.Standing,
		state: FilterState.Active,
		disabledReason: FilterDisabledReason.None,
		ruleChangedAt: 1,
		actionChangedAt: 1,
		rule: { version: 1, test },
		priority: 0,
		stop: false,
		actionLabelId: FILTER_NO_ACTION,
		actionMailboxId: FILTER_NO_ACTION,
		createdAt: 1,
		updatedAt: 1,
		...over,
	});
	const movedTo = (
		filters: FilterItem[],
		msg: FilterMessage,
		labelFolders = new Map<string, string>(),
	) =>
		pipeline().decide({ filters, getDomain, labelFolders }, msg).move
			?.destinationMailboxId;

	const older = filter("older", sender, { actionMailboxId: "mbx-older" });
	const newer = (test: FilterTestItem, over: Partial<FilterItem>) =>
		filter("newer", test, { actionChangedAt: 9, ...over });

	it("moves by the sender, past a newer filter on the text that only labels", () => {
		const filters = [older, newer(inText, { actionLabelId: "lbl-a" })];

		assert.equal(movedTo(filters, headers), older.actionMailboxId);
		assert.deepEqual(
			pipeline().decide(
				{ filters, getDomain, labelFolders: new Map() },
				fromGithub,
			),
			{
				labels: [{ labelId: "lbl-a", filterId: "newer" }],
				move: {
					destinationMailboxId: older.actionMailboxId,
					filterId: "older",
				},
			},
		);
	});

	it("waits behind a filter on the text that moves, by a label's folder too, or stops", () => {
		const byLabel = new Map([["lbl-a", "mbx-label"]]);
		for (const over of [
			{ actionMailboxId: "mbx-newer" },
			{ actionLabelId: "lbl-a" },
			{ stop: true },
		]) {
			const filters = [older, newer(inText, over)];
			assert.equal(movedTo(filters, headers, byLabel), undefined);
		}
	});

	it("waits for a filter on both a header and the text, unless the header says no", () => {
		const both = (key: string): FilterItem =>
			newer(
				{ test: "allof", tests: [{ ...sender, key }, inText] },
				{ actionMailboxId: "mbx-newer" },
			);

		assert.equal(movedTo([older, both("github.com")], headers), undefined);
		assert.equal(movedTo([older, both("github.com")], fromGithub), "mbx-newer");
		assert.equal(
			movedTo([older, both("stripe.com")], headers),
			older.actionMailboxId,
		);
	});
});
