import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type FilterClauses,
	type FilterItem,
	filterRuleFromClauses,
} from "@remit/data-ports";
import { NotFoundError } from "@remit/data-ports/errors";
import {
	FilterDisabledReason,
	FilterMatchOperator,
	FilterScope,
	FilterState,
} from "@remit/domain-enums";
import type { RuleNarrowing } from "@remit/mailbox-service";
import type { RemitClient } from "./data-client.js";
import {
	applyOrganize,
	BODY_CONTENT_REJECTION_MESSAGE,
	matchOrganize,
	ORGANIZE_PAGE_SIZE,
	type OrganizeCandidate,
	type OrganizeMatchDeps,
	type OrganizeMatched,
	type OrganizePass,
	type OrganizePredicate,
} from "./organize.js";

const ACCOUNT_CONFIG_ID = "cfg-1";

const EVERY_FOLDER: OrganizePass = {
	scope: { kind: "Account", mailboxIds: ["mbox-inbox"] },
	until: Number.POSITIVE_INFINITY,
	startPosition: "",
};

type ClausePredicate = Partial<FilterClauses & Omit<OrganizePredicate, "rule">>;

const predicate = ({
	matchOperator = FilterMatchOperator.And,
	literalClauses = [],
	...over
}: ClausePredicate = {}): OrganizePredicate => ({
	rule: filterRuleFromClauses({ matchOperator, literalClauses }),
	actionLabelId: "None",
	actionMailboxId: "None",
	...over,
});

/** A predicate that matches every corpus row whose subject says "reservation". */
const reservations = (over: ClausePredicate = {}): OrganizePredicate =>
	predicate({
		literalClauses: [{ field: "Subject", value: "reservation" }],
		...over,
	});

/**
 * Run the matcher and assert it accepted the predicate, so every test that only
 * cares about the matched set reads the accepted arm directly. A rejection is a
 * result, not a throw (reader #463), so without this the two would be silently
 * interchangeable at the call site.
 */
const matchAccepted = async (
	deps: OrganizeMatchDeps,
	accountConfigId: string,
	p: OrganizePredicate,
	over: Partial<OrganizePass> = {},
): Promise<OrganizeMatched> => {
	const result = await matchOrganize(deps, accountConfigId, p, {
		...EVERY_FOLDER,
		...over,
	});
	assert.ok(
		result.rejected === null,
		`expected an accepted match, got: ${result.rejected?.message}`,
	);
	return result;
};

/** A standing filter fixture — the account's already-existing rules. */
const filterItem = (over: Partial<FilterItem> = {}): FilterItem => ({
	filterId: "filter-other",
	accountConfigId: ACCOUNT_CONFIG_ID,
	name: "other filter",
	scope: FilterScope.Standing,
	state: FilterState.Active,
	disabledReason: FilterDisabledReason.None,
	ruleChangedAt: 0,
	actionChangedAt: 0,
	rule: filterRuleFromClauses({
		matchOperator: FilterMatchOperator.And,
		literalClauses: [],
	}),
	priority: 0,
	stop: false,
	actionLabelId: "None",
	actionMailboxId: "None",
	createdAt: 0,
	updatedAt: 0,
	...over,
});

/**
 * A client that records MessageLabel writes and blows up if the back-apply path
 * ever writes a Filter — the RFC 034 guardrail: this scope never
 * persists a standing rule.
 *
 * `activeFilters`/`threadMessages` model the account's
 * *other*, already-existing standing filters and message rows. A back-apply
 * never arbitrates against them (reader #497), so `filterReads` pins that the
 * Active filter set is not even consulted.
 */
const trackingClient = (
	seed: {
		activeFilters?: FilterItem[];
		/** The mail that can't have a label. */
		withoutLabel?: string;
		threadMessages?: Record<
			string,
			{ fromEmail?: string; fromName?: string; subject?: string }
		>;
	} = {},
) => {
	const labeled: Array<{ messageId: string; labelId: string }> = [];
	let filterWrites = 0;
	let filterReads = 0;
	const moves: Array<{ messageId: string; destinationMailboxId: string }> = [];
	const activeFilters = seed.activeFilters ?? [];
	const threadMessages = seed.threadMessages ?? {};
	const client = {
		messageLabel: {
			apply: async (input: {
				messageId: string;
				labelId: string;
				accountConfigId: string;
				appliedByFilterId?: string;
			}) => {
				assert.equal(
					input.appliedByFilterId,
					undefined,
					"back-apply must never attribute a filter",
				);
				if (input.messageId === seed.withoutLabel) throw new Error("No label");
				labeled.push({ messageId: input.messageId, labelId: input.labelId });
				return {} as never;
			},
		},
		message: {
			placesOf: async (messageIds: string[]) =>
				messageIds.map((messageId) => ({ messageId, listedIn: "mbox-src" })),
		},
		moveMails: async (
			_accountId: string,
			messageIds: string[],
			{ to }: { to: string },
		) => {
			for (const messageId of messageIds) {
				moves.push({ messageId, destinationMailboxId: to });
			}
			return messageIds;
		},
		mailbox: {
			resolveAccountId: async () => "acct-1",
		},
		threadMessage: {
			get: async (_accountConfigId: string, messageId: string) => {
				const row = threadMessages[messageId];
				if (!row) {
					throw new NotFoundError("ThreadMessage not found");
				}
				return {
					threadMessageId: messageId,
					fromEmail: row.fromEmail,
					fromName: row.fromName,
					subject: row.subject,
				} as never;
			},
		},
		filter: {
			create: async () => {
				filterWrites += 1;
				return {} as never;
			},
			listByAccountAndState: async () => {
				filterReads += 1;
				return activeFilters;
			},
			refreshExpiry: async (filter: FilterItem) => filter,
		},
	} as unknown as RemitClient;
	return {
		client,
		labeled,
		moves,
		filterWrites: () => filterWrites,
		filterReads: () => filterReads,
	};
};

const candidate = (
	messageId: string,
	over: Partial<OrganizeCandidate["message"]> = {},
): OrganizeCandidate => ({
	messageId,
	position: messageId,
	createdAt: 0,
	message: {
		from: "",
		fromName: "",
		subject: "",
		text: "",
		listId: "",
		classifierScores: [],
		...over,
	},
});

const reservation = (messageId: string): OrganizeCandidate =>
	candidate(messageId, { subject: "Dinner reservation" });

/** Deps that serve the given corpus as one page. */
const corpusDeps = (corpus: OrganizeCandidate[]): OrganizeMatchDeps => ({
	listAccountFilterMessages: async () => ({ items: corpus }),
});

describe("matchOrganize", () => {
	it("matches nothing when the predicate has no clause", async () => {
		const { messageIds } = await matchAccepted(
			corpusDeps([reservation("msg-1")]),
			ACCOUNT_CONFIG_ID,
			predicate(),
		);

		assert.deepEqual(messageIds, []);
	});

	it("matches every message of one source folder when the predicate has no clause", async () => {
		const queried: Array<readonly string[] | undefined> = [];
		const { messageIds } = await matchAccepted(
			{
				listAccountFilterMessages: async (_accountConfigId, query) => {
					queried.push(query.mailboxIds);
					return { items: [reservation("msg-1"), candidate("msg-2")] };
				},
			},
			ACCOUNT_CONFIG_ID,
			predicate(),
			{ scope: { kind: "SourceFolder", mailboxIds: ["mbox-src"] } },
		);

		assert.deepEqual(messageIds, ["msg-1", "msg-2"]);
		assert.deepEqual(queried, [["mbox-src"]]);
	});

	it("matches nothing for a filter with no clause run over a single inbox", async () => {
		const { messageIds } = await matchAccepted(
			corpusDeps([reservation("msg-1"), candidate("msg-2")]),
			ACCOUNT_CONFIG_ID,
			predicate(),
			{ scope: { kind: "Filter", mailboxIds: ["mbox-inbox"] } },
		);

		assert.deepEqual(messageIds, []);
	});

	it("matches a literal predicate against the corpus", async () => {
		const { messageIds } = await matchAccepted(
			corpusDeps([
				candidate("msg-1", { subject: "Dinner reservation" }),
				candidate("msg-2", { subject: "Weekly newsletter" }),
				candidate("msg-3", { subject: "Table reservation confirmed" }),
			]),
			ACCOUNT_CONFIG_ID,
			reservations(),
		);

		assert.deepEqual(messageIds, ["msg-1", "msg-3"]);
	});

	it("refuses a body-content (HasWords) clause as a result rather than matching it against a preview", async () => {
		const result = await matchOrganize(
			corpusDeps([reservation("msg-1")]),
			ACCOUNT_CONFIG_ID,
			predicate({ literalClauses: [{ field: "HasWords", value: "invoice" }] }),
			EVERY_FOLDER,
		);

		assert.deepEqual(result.rejected, {
			reason: "BodyContentUnsupported",
			message: BODY_CONTENT_REJECTION_MESSAGE,
		});
	});

	it("propagates a failed corpus read loudly", async () => {
		await assert.rejects(
			() =>
				matchOrganize(
					{
						listAccountFilterMessages: async () => {
							throw new Error("SQLITE_BUSY");
						},
					},
					ACCOUNT_CONFIG_ID,
					reservations(),
					EVERY_FOLDER,
				),
			/SQLITE_BUSY/,
		);
	});
});

describe("back-apply pipeline (matchOrganize -> applyOrganize)", () => {
	const matching = ["msg-1", "msg-2", "msg-3"];
	const corpus = (): OrganizeCandidate[] => [
		...matching.map((id) => reservation(id)),
		candidate("msg-miss", { subject: "Weekly newsletter" }),
	];

	it("applies the label to all N matches in one pass and writes zero Filter rows", async () => {
		const p = reservations({ actionLabelId: "lbl-1" });

		// The preview and the apply share the same matcher — the previewed set is
		// exactly what gets applied.
		const previewed = await matchAccepted(
			corpusDeps(corpus()),
			ACCOUNT_CONFIG_ID,
			p,
		);
		const applied = await matchAccepted(
			corpusDeps(corpus()),
			ACCOUNT_CONFIG_ID,
			p,
		);
		assert.deepEqual(previewed, applied);

		const tracked = trackingClient();
		const result = await applyOrganize(
			tracked.client,
			ACCOUNT_CONFIG_ID,
			applied.messageIds,
			p,
		);

		assert.equal(result.applied, matching.length);
		assert.equal(result.failed, 0);
		assert.deepEqual(
			tracked.labeled.map((row) => row.messageId).sort(),
			matching,
		);
		assert.ok(
			tracked.labeled.every((row) => row.labelId === "lbl-1"),
			"every matching message gets the requested label",
		);
		assert.equal(tracked.filterWrites(), 0, "no Filter row is ever created");
	});

	it("moves every match and writes zero Filter rows", async () => {
		const p = reservations({ actionMailboxId: "mbox-target" });

		const { messageIds: matched } = await matchAccepted(
			corpusDeps(corpus()),
			ACCOUNT_CONFIG_ID,
			p,
		);
		const tracked = trackingClient();
		const result = await applyOrganize(
			tracked.client,
			ACCOUNT_CONFIG_ID,
			matched,
			p,
		);

		assert.equal(result.applied, matching.length);
		assert.equal(result.failed, 0);
		assert.deepEqual(
			tracked.moves.map((m) => m.messageId).sort(),
			matching,
			"every matched message is moved once",
		);
		assert.ok(
			tracked.moves.every((m) => m.destinationMailboxId === "mbox-target"),
			"every move targets the requested mailbox",
		);
		assert.equal(
			tracked.labeled.length,
			0,
			"a move-only action applies no label",
		);
		assert.equal(tracked.filterWrites(), 0, "no Filter row is ever created");
	});

	it("applies both a label and a move when both actions are requested", async () => {
		const p = reservations({
			actionLabelId: "lbl-1",
			actionMailboxId: "mbox-target",
		});

		const { messageIds: matched } = await matchAccepted(
			corpusDeps([reservation("msg-1")]),
			ACCOUNT_CONFIG_ID,
			p,
		);
		const tracked = trackingClient();
		const result = await applyOrganize(
			tracked.client,
			ACCOUNT_CONFIG_ID,
			matched,
			p,
		);

		assert.equal(result.applied, 1);
		assert.equal(result.failed, 0);
		assert.deepEqual(tracked.labeled, [
			{ messageId: "msg-1", labelId: "lbl-1" },
		]);
		assert.deepEqual(
			tracked.moves.map((m) => m.messageId),
			["msg-1"],
		);
	});
});

it("leaves a mail that can't have its label where it is, and goes on", async () => {
	const tracked = trackingClient({ withoutLabel: "msg-1" });

	const result = await applyOrganize(
		tracked.client,
		ACCOUNT_CONFIG_ID,
		["msg-1", "msg-2"],
		reservations({ actionLabelId: "lbl-1", actionMailboxId: "mbox-target" }),
	);

	assert.deepEqual(result, {
		applied: 1,
		failed: 1,
		failures: ["No label"],
		queuedFor: "acct-1",
	});
	assert.deepEqual(
		tracked.moves.map(({ messageId }) => messageId),
		["msg-2"],
	);
});

/**
 * A standing filter acts when a message is first seen and when the user presses
 * "run rules now", and holds no claim afterwards. A later apply is the newer
 * event, so it moves the mail — and because nothing is suppressed, `applied`
 * counts moves that happened rather than moves that were skipped (reader #497).
 */
describe("a user-initiated apply outranks every standing filter (reader #497)", () => {
	it("moves a hand-picked selection a standing filter claims for a different mailbox", async () => {
		const picked = ["msg-1", "msg-2", "msg-3"];
		const p = reservations({ actionMailboxId: "mbox-projects" });
		// The standing rule that filed all three into Archive in the first place —
		// moving them back out is the whole point of the button.
		const standing = filterItem({
			filterId: "filter-github",
			ruleChangedAt: 1_000,
			actionChangedAt: 1_000,
			actionMailboxId: "mbox-archive",
			rule: filterRuleFromClauses({
				matchOperator: FilterMatchOperator.And,
				literalClauses: [{ field: "Subject", value: "reservation" }],
			}),
		});

		const { messageIds: matched } = await matchAccepted(
			corpusDeps(picked.map((id) => reservation(id))),
			ACCOUNT_CONFIG_ID,
			p,
		);
		const tracked = trackingClient({
			activeFilters: [standing],
			threadMessages: Object.fromEntries(
				picked.map((id) => [id, { subject: "Dinner reservation" }]),
			),
		});
		const result = await applyOrganize(
			tracked.client,
			ACCOUNT_CONFIG_ID,
			matched,
			p,
		);

		assert.deepEqual(
			tracked.moves.map((move) => move.messageId).sort(),
			picked,
			"every hand-picked message moves",
		);
		assert.ok(
			tracked.moves.every(
				(move) => move.destinationMailboxId === "mbox-projects",
			),
			"the destination is the one the user picked, not the standing filter's",
		);
		assert.equal(
			result.applied,
			tracked.moves.length,
			"the reported count equals the moves that actually happened",
		);
		assert.equal(result.failed, 0);
		assert.equal(
			tracked.filterReads(),
			0,
			"the account's standing filters are not consulted at all",
		);
	});
});

describe("matchOrganize with ListId and FromDomain clauses", () => {
	it("matches a ListId clause exactly off the thread rows", async () => {
		const deps = corpusDeps([
			candidate("msg-1", { listId: "weekly.news.example.com" }),
			candidate("msg-2", { listId: "news.example.com" }),
			candidate("msg-3", {}),
		]);

		const { messageIds } = await matchAccepted(
			deps,
			ACCOUNT_CONFIG_ID,
			predicate({
				literalClauses: [{ field: "ListId", value: "weekly.news.example.com" }],
			}),
		);

		assert.deepEqual(messageIds, ["msg-1"]);
	});

	it("matches a FromDomain clause public-suffix aware off the thread rows", async () => {
		const deps = corpusDeps([
			candidate("msg-1", { from: "notifications@github.com" }),
			candidate("msg-2", { from: "ci@sub.github.com" }),
			candidate("msg-3", { from: "attacker@github.com.evil.example" }),
		]);

		const { messageIds } = await matchAccepted(
			deps,
			ACCOUNT_CONFIG_ID,
			predicate({
				literalClauses: [{ field: "FromDomain", value: "github.com" }],
			}),
		);

		assert.deepEqual(messageIds, ["msg-1", "msg-2"]);
	});

	it("applies a ListId predicate to exactly the previewed set (preview == apply)", async () => {
		const deps = corpusDeps([
			candidate("msg-1", { listId: "weekly.news.example.com" }),
			candidate("msg-2", { listId: "weekly.news.example.com" }),
			candidate("msg-3", { listId: "other.example.com" }),
		]);
		const p = predicate({
			actionLabelId: "lbl-list",
			literalClauses: [{ field: "ListId", value: "weekly.news.example.com" }],
		});

		const previewed = await matchAccepted(deps, ACCOUNT_CONFIG_ID, p);
		const applied = await matchAccepted(deps, ACCOUNT_CONFIG_ID, p);
		assert.deepEqual(previewed, applied);
		assert.deepEqual(previewed.messageIds, ["msg-1", "msg-2"]);

		const tracked = trackingClient();
		const result = await applyOrganize(
			tracked.client,
			ACCOUNT_CONFIG_ID,
			applied.messageIds,
			p,
		);

		assert.equal(result.applied, 2);
		assert.equal(result.failed, 0);
		assert.deepEqual(tracked.labeled.map((row) => row.messageId).sort(), [
			"msg-1",
			"msg-2",
		]);
	});
});

/**
 * The corpus read a real deployment gets: the store evaluates the terms and
 * the caller pages the MATCHES. Modelled here rather than stubbed with a fixed
 * array so a matcher that reads only the newest page cannot pass.
 */
const storeBackedDeps = (
	rows: readonly OrganizeCandidate[],
): OrganizeMatchDeps & { pagesRead: () => number } => {
	let pagesRead = 0;
	const termMatches = (
		term: { field: string; contains: string },
		row: OrganizeCandidate,
	): boolean => {
		const needle = term.contains.toLowerCase();
		if (term.field === "subject") {
			return row.message.subject.toLowerCase().includes(needle);
		}
		if (term.field === "listId") {
			return row.message.listId.toLowerCase().includes(needle);
		}
		return `${row.message.fromName} ${row.message.from}`
			.toLowerCase()
			.includes(needle);
	};
	const narrowedBy = (query: RuleNarrowing) =>
		rows.filter((row) =>
			query.terms.length === 0
				? true
				: query.operator === "or"
					? query.terms.some((term) => termMatches(term, row))
					: query.terms.every((term) => termMatches(term, row)),
		);
	return {
		listAccountFilterMessages: async (_accountConfigId, query) => {
			pagesRead += 1;
			const narrowed = narrowedBy(query);
			const offset = query.continuationToken
				? Number(query.continuationToken)
				: 0;
			const items = narrowed
				.slice(offset, offset + query.limit)
				.map((row, index) => ({
					...row,
					position: String(offset + index + 1),
				}));
			const next = offset + items.length;
			return {
				items,
				continuationToken: next < narrowed.length ? String(next) : undefined,
			};
		},
		pagesRead: () => pagesRead,
	};
};

describe("literal matching bounds the result, not the corpus (reader #459)", () => {
	const quietSender = candidate("quiet-sender", {
		from: "noreply@bank.example",
		fromName: "Statements",
		subject: "Your March statement",
	});
	const newerNoise = Array.from({ length: ORGANIZE_PAGE_SIZE + 1 }, (_, i) =>
		candidate(`noise-${i}`, {
			from: "digest@other.example",
			fromName: "Digest",
			subject: `Daily digest ${i}`,
		}),
	);

	it("matches a domain rule against mail older than a whole page of newer misses", async () => {
		const deps = storeBackedDeps([...newerNoise, quietSender]);

		const { messageIds } = await matchAccepted(
			deps,
			ACCOUNT_CONFIG_ID,
			predicate({
				literalClauses: [{ field: "FromDomain", value: "bank.example" }],
			}),
		);

		assert.deepEqual(messageIds, ["quiet-sender"]);
	});

	it("reads one narrowed page rather than paging the whole mailbox", async () => {
		const deps = storeBackedDeps([...newerNoise, quietSender]);

		await matchAccepted(
			deps,
			ACCOUNT_CONFIG_ID,
			predicate({
				literalClauses: [{ field: "From", value: "noreply@bank.example" }],
			}),
		);

		assert.equal(deps.pagesRead(), 1);
	});

	it("still refines what the store returned: a term is a narrowing, not the verdict", async () => {
		const deps = storeBackedDeps([
			candidate("spoofed", { from: "billing@bank.example.evil.test" }),
			quietSender,
		]);

		const { messageIds } = await matchAccepted(
			deps,
			ACCOUNT_CONFIG_ID,
			predicate({
				literalClauses: [{ field: "FromDomain", value: "bank.example" }],
			}),
		);

		assert.deepEqual(messageIds, ["quiet-sender"]);
	});

	it("reads a big selection page by page, each mail once", async () => {
		const matching = Array.from(
			{ length: ORGANIZE_PAGE_SIZE * 2 + 1 },
			(_, i) => candidate(`hit-${i}`, { from: "noreply@bank.example" }),
		);
		const deps = storeBackedDeps(matching);
		const sizes: number[] = [];
		const ids: string[] = [];

		let startPosition = "";
		do {
			const page = await matchAccepted(
				deps,
				ACCOUNT_CONFIG_ID,
				predicate({
					literalClauses: [{ field: "FromDomain", value: "bank.example" }],
				}),
				{ startPosition },
			);
			sizes.push(page.messageIds.length);
			ids.push(...page.messageIds);
			startPosition = page.nextPosition;
		} while (startPosition);

		assert.deepEqual(sizes, [ORGANIZE_PAGE_SIZE, ORGANIZE_PAGE_SIZE, 1]);
		assert.deepEqual(
			ids,
			matching.map(({ messageId }) => messageId),
		);
	});

	it("pages a nested rule it cannot narrow until the page fills", async () => {
		const corpus = Array.from({ length: ORGANIZE_PAGE_SIZE * 3 }, (_, i) =>
			candidate(`mail-${i}`, {
				from: "noreply@bank.example",
				subject: i % 2 === 0 ? "Statement" : "Daily digest",
			}),
		);
		const deps = storeBackedDeps(corpus);

		const { messageIds } = await matchAccepted(deps, ACCOUNT_CONFIG_ID, {
			...predicate(),
			rule: {
				version: 1,
				test: {
					test: "allof",
					tests: [
						{
							test: "address",
							match: "Is",
							part: "RegistrableDomain",
							key: "bank.example",
						},
						{
							test: "not",
							operand: {
								test: "header",
								match: "Contains",
								header: "Subject",
								key: "digest",
							},
						},
					],
				},
			},
		});

		assert.equal(messageIds.length, ORGANIZE_PAGE_SIZE);
		assert.equal(deps.pagesRead(), 2);
	});

	it("never queries for clauses nothing can satisfy", async () => {
		const deps = storeBackedDeps([quietSender]);

		const { messageIds } = await matchAccepted(
			deps,
			ACCOUNT_CONFIG_ID,
			predicate({
				literalClauses: [{ field: "From", value: "   " }],
			}),
		);

		assert.deepEqual(messageIds, []);
		assert.equal(deps.pagesRead(), 0);
	});

	it("counts one match for mail filed in two folders", async () => {
		const deps = storeBackedDeps([
			candidate("filed-twice", { from: "noreply@bank.example" }),
			candidate("filed-twice", { from: "noreply@bank.example" }),
		]);

		const { messageIds } = await matchAccepted(
			deps,
			ACCOUNT_CONFIG_ID,
			predicate({
				literalClauses: [{ field: "FromDomain", value: "bank.example" }],
			}),
		);

		assert.deepEqual(messageIds, ["filed-twice"]);
	});
});
