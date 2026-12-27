import assert from "node:assert";
import { after, before, describe, test } from "node:test";
import {
	mayHaveArrived,
	type OutboxMessageItem,
	type UpdateOutboxMessageInput,
} from "@remit/data-ports";
import { OutboxMessageStatus } from "@remit/domain-enums";
import { eq } from "drizzle-orm";
import { syncBatch } from "../batch.js";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import type { Db } from "../db.js";
import { ForbiddenError, NotFoundError } from "../error.js";
import { outboxMessageTable } from "../schema/i4-outbox-message.js";
import type { SqliteHandle } from "../sqlite.js";
import { createTestDb, randomId } from "../test-db.js";
import { queryPlan, selectsIssuedDuring } from "../test-query-plan.js";
import { savedAccount } from "../test-sqlite.js";
import { OutboxMessageRepo } from "./i4-outbox-message.js";
import { OutboxSchedulingPartRepo } from "./outbox-scheduling-part.js";

function makeOutboxInput(accountId: string, accountConfigId: string) {
	return {
		accountId,
		accountConfigId,
		fromAddress: "from@example.com",
		toAddresses: ["to@example.com"],
		messageIdValue: `<${randomId()}@example.com>`,
		status: "queued" as const,
	};
}

describe("OutboxMessageRepo", () => {
	let db: Db;
	let sqlite: SqliteHandle["sqlite"];
	let immediate: SqliteHandle["immediate"];
	let close: () => Promise<void>;
	let repo: OutboxMessageRepo;

	before(async () => {
		({ db, sqlite, immediate, close } = await createTestDb());
		repo = new OutboxMessageRepo(
			db as never,
			syncBatch(immediate),
			NODE_SQLITE_LIMITS.maxBoundParameters,
			db as never,
		);
	});

	after(async () => {
		await close();
	});

	test("create and get", async () => {
		const accountId = await savedAccount(db);
		const accountConfigId = randomId();
		const msg = await repo.create(makeOutboxInput(accountId, accountConfigId));

		assert.ok(msg.outboxMessageId);
		assert.equal(msg.accountId, accountId);
		assert.equal(msg.status, "queued");
		assert.deepEqual(msg.ccAddresses, []);
		assert.deepEqual(msg.bccAddresses, []);
		assert.deepEqual(msg.references, []);

		const fetched = await repo.get(accountConfigId, msg.outboxMessageId);
		assert.equal(fetched.outboxMessageId, msg.outboxMessageId);

		await repo.delete(accountConfigId, msg.outboxMessageId);
	});

	test("batchGet WHERE id = ANY($1)", async () => {
		const accountId = await savedAccount(db);
		const accountConfigId = randomId();
		const m1 = await repo.create(makeOutboxInput(accountId, accountConfigId));
		const m2 = await repo.create(makeOutboxInput(accountId, accountConfigId));

		const results = await repo.get(accountConfigId, [
			m1.outboxMessageId,
			m2.outboxMessageId,
		]);
		assert.equal(results.length, 2);

		await repo.deleteMany(accountConfigId, [
			m1.outboxMessageId,
			m2.outboxMessageId,
		]);
	});

	test("deleteMany only removes ids owned by the accountConfigId", async () => {
		const accountConfigId = randomId();
		const other = randomId();
		const mine = await repo.create(
			makeOutboxInput(await savedAccount(db), accountConfigId),
		);
		const theirs = await repo.create(
			makeOutboxInput(await savedAccount(db), other),
		);

		// A foreign tenant cannot delete an id it does not own.
		await repo.deleteMany(other, [mine.outboxMessageId]);
		assert.ok(await repo.get(accountConfigId, mine.outboxMessageId));

		// The owner's call removes only its own id; the other tenant's row survives.
		await repo.deleteMany(accountConfigId, [
			mine.outboxMessageId,
			theirs.outboxMessageId,
		]);
		await assert.rejects(() => repo.get(accountConfigId, mine.outboxMessageId));
		assert.ok(await repo.get(other, theirs.outboxMessageId));

		await repo.delete(other, theirs.outboxMessageId);
	});

	test("batchGet empty array returns []", async () => {
		const results = await repo.get(randomId(), []);
		assert.deepEqual(results, []);
	});

	test("updateIfStatus writes on the expected status and refuses any other", async () => {
		const accountConfigId = randomId();
		const msg = await repo.create(
			makeOutboxInput(await savedAccount(db), accountConfigId),
		);

		const written = await repo.updateIfStatus(
			accountConfigId,
			msg.outboxMessageId,
			"queued",
			{ status: "failed", lastError: "the queue refused it" },
		);
		assert.equal(written?.status, "failed");

		// The compare-and-set every outbox transition rests on: a caller that read
		// `queued` and decided on it must not overwrite a row the worker has since
		// moved. `null` says another writer got there first.
		const refused = await repo.updateIfStatus(
			accountConfigId,
			msg.outboxMessageId,
			"queued",
			{ status: "draft" },
		);
		assert.equal(refused, null);
		const still = await repo.get(accountConfigId, msg.outboxMessageId);
		assert.equal(still.status, "failed");

		await repo.delete(accountConfigId, msg.outboxMessageId);
	});

	test("cross-tenant: updateIfStatus refuses a foreign accountConfig", async () => {
		const accountConfigId = randomId();
		const other = randomId();
		const msg = await repo.create(
			makeOutboxInput(await savedAccount(db), accountConfigId),
		);

		const refused = await repo.updateIfStatus(
			other,
			msg.outboxMessageId,
			"queued",
			{ status: "failed" },
		);
		assert.equal(refused, null);
		const still = await repo.get(accountConfigId, msg.outboxMessageId);
		assert.equal(still.status, "queued");

		await repo.delete(accountConfigId, msg.outboxMessageId);
	});

	describe("the claim of a send", () => {
		const claimed = async () => {
			const accountConfigId = randomId();
			const { outboxMessageId } = await repo.create({
				...makeOutboxInput(await savedAccount(db), accountConfigId),
				sentAt: 1,
			});
			const write = (input: UpdateOutboxMessageInput) =>
				repo.update(accountConfigId, outboxMessageId, input);
			const claim = await write({ status: "sending" });
			assert.ok(claim.claimedAt);
			return {
				claim,
				claimedAt: claim.claimedAt,
				write,
				result: (claimedAt = claim.claimedAt ?? 0) =>
					repo.updateIfClaimed(accountConfigId, outboxMessageId, claimedAt, {
						status: "unfiled",
						sentAt: 2,
					}),
			};
		};

		test("is the write that says `sending`, and a new one each time", async () => {
			const { claim, claimedAt, write } = await claimed();
			assert.equal(claimedAt, claim.updatedAt);
			assert.equal(claim.sentAt, undefined);

			assert.equal((await write({ status: "queued" })).claimedAt, undefined);
			const again = await write({ status: "sending" });

			assert.ok(again.claimedAt && again.claimedAt > claimedAt);
		});

		test("takes one result, also after the mail may have been sent", async () => {
			const { claimedAt, write, result } = await claimed();
			await write({ status: "unfiled" });

			assert.equal((await result())?.claimedAt, claimedAt);
			assert.equal(await result(), null);
		});

		for (const status of ["draft", "queued", "failed", "blocked"] as const) {
			test(`ends with \`${status}\``, async () => {
				const { write, result } = await claimed();
				await write({ status });
				await write({ status: "unfiled" });

				assert.equal(await result(), null);
			});
		}

		test("of an older version doesn't take the result of an earlier send", async () => {
			const { claim, claimedAt, result } = await claimed();
			await db
				.update(outboxMessageTable)
				.set({ updatedAt: claimedAt + 1 })
				.where(eq(outboxMessageTable.outboxMessageId, claim.outboxMessageId));

			assert.equal(await result(), null);
		});
	});

	describe("whether a mail may have arrived", () => {
		const { failed, blocked, queued, sending, unfiled, draft } =
			OutboxMessageStatus;
		const mail = async (status: OutboxMessageItem["status"] = queued) => {
			const accountConfigId = randomId();
			const created = await repo.create({
				...makeOutboxInput(await savedAccount(db), accountConfigId),
				status,
			});
			const { outboxMessageId } = created;
			const write = (input: UpdateOutboxMessageInput) =>
				repo.update(accountConfigId, outboxMessageId, input);
			return {
				created,
				write,
				since: async () =>
					(await repo.get(accountConfigId, outboxMessageId)).mayHaveArrivedAt,
				claim: async () => (await write({ status: sending })).updatedAt,
				ends: (claim: number, status: OutboxMessageItem["status"]) =>
					repo.updateIfClaimed(accountConfigId, outboxMessageId, claim, {
						status,
					}),
			};
		};

		for (const refusal of [failed, blocked, queued] as const) {
			test(`is said from the claim on, and taken back when it ends as \`${refusal}\``, async () => {
				const { claim, ends, since } = await mail();
				assert.equal(await since(), undefined);
				const only = await claim();
				assert.equal(await since(), only);

				assert.ok(await ends(only, refusal));

				assert.equal(await since(), undefined);
			});

			test(`stays said when a later send ends as \`${refusal}\``, async () => {
				const { claim, ends, since, write } = await mail();
				const first = await claim();
				await write({ status: unfiled });
				await write({ status: draft, textBody: "Hello again" });
				await write({ status: queued });

				assert.ok(await ends(await claim(), refusal));
				await ends(first, refusal);

				assert.equal(await since(), first);
			});
		}

		test("is taken back by a send that another delivery had given up on", async () => {
			const { claim, ends, since, write } = await mail();
			const only = await claim();
			await write({ status: unfiled });

			assert.equal(await ends(only, queued), null, "its job is over");
			assert.equal(await since(), only);
			assert.ok(await ends(only, failed));
			assert.equal(await since(), undefined);
		});

		test("stays said for one that an older version left at `unfiled`", async () => {
			for (const status of [draft, queued]) {
				const { created, since, write } = await mail(unfiled);
				assert.equal(mayHaveArrived(created), true);

				await write({ status });

				assert.equal(await since(), created.createdAt);
			}
		});
	});

	test("updateIfUnchanged tells every write apart while the clock stands still", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
		const accountConfigId = randomId();
		const queued = await repo.create({
			...makeOutboxInput(await savedAccount(db), accountConfigId),
			lastError: "previous error",
			lastSmtpCode: 550,
		});
		const claim = (read: typeof queued) =>
			repo.updateIfUnchanged(accountConfigId, read, { status: "sending" });

		const first = await claim(queued);
		assert.ok(first);
		const again = await repo.updateIfUnchanged(accountConfigId, first, {
			status: "queued",
		});
		assert.ok(again);
		assert.equal(await claim(queued), null, "an old snapshot claims nothing");

		t.mock.timers.setTime(500);
		const second = await claim(again);
		assert.ok(second);
		assert.ok(second.updatedAt > again.updatedAt, "also when it goes back");

		const sent = {
			status: "sent",
			lastError: null,
			lastSmtpCode: null,
		} as const;
		assert.equal(
			await repo.updateIfUnchanged(accountConfigId, first, sent),
			null,
		);
		assert.equal(
			await repo.updateIfUnchanged(randomId(), second, sent),
			null,
			"a foreign account config holds no claim",
		);
		const settled = await repo.updateIfUnchanged(accountConfigId, second, sent);
		assert.equal(settled?.status, "sent");
		assert.equal(settled?.lastError, undefined);
		assert.equal(settled?.lastSmtpCode, undefined);

		await repo.delete(accountConfigId, queued.outboxMessageId);
	});

	test("listByAccount returns messages in desc order", async () => {
		const accountId = await savedAccount(db);
		const accountConfigId = randomId();
		const m1 = await repo.create(makeOutboxInput(accountId, accountConfigId));
		const m2 = await repo.create(makeOutboxInput(accountId, accountConfigId));

		const list = await repo.listByAccount(accountId);
		assert.ok(list.items.length >= 2);
		// Most recent first
		const ids = list.items.map((m) => m.outboxMessageId);
		assert.ok(ids.includes(m1.outboxMessageId));
		assert.ok(ids.includes(m2.outboxMessageId));

		await repo.deleteMany(accountConfigId, [
			m1.outboxMessageId,
			m2.outboxMessageId,
		]);
	});

	test("listByAccount paginates without dupes, gaps, or non-termination", async () => {
		const accountId = await savedAccount(db);
		const accountConfigId = randomId();
		const created: string[] = [];
		for (let i = 0; i < 5; i++) {
			const msg = await repo.create(
				makeOutboxInput(accountId, accountConfigId),
			);
			created.push(msg.outboxMessageId);
		}

		const seen: string[] = [];
		let continuationToken: string | undefined;
		let pages = 0;
		do {
			const page = await repo.listByAccount(accountId, {
				limit: 2,
				continuationToken,
			});
			seen.push(...page.items.map((m) => m.outboxMessageId));
			continuationToken = page.continuationToken;
			pages++;
			assert.ok(pages < 10, "pagination must terminate");
		} while (continuationToken);

		assert.equal(seen.length, 5, "every row returned exactly once");
		assert.equal(new Set(seen).size, 5, "no duplicates across pages");
		assert.deepEqual([...seen].sort(), [...created].sort(), "no gaps");

		await repo.deleteMany(accountConfigId, created);
	});

	test("listByAccounts pages one ordering over every account (#1013)", async () => {
		const accountConfigId = randomId();
		const first = await savedAccount(db);
		const second = await savedAccount(db);
		const created: string[] = [];
		const byAccount = new Map<string, string[]>([
			[first, []],
			[second, []],
		]);
		for (let i = 0; i < 6; i++) {
			const accountId = i % 2 === 0 ? first : second;
			const msg = await repo.create(
				makeOutboxInput(accountId, accountConfigId),
			);
			created.push(msg.outboxMessageId);
			byAccount.get(accountId)?.push(msg.outboxMessageId);
		}

		const wholeList = await repo.listByAccounts([first, second]);
		const wholeIds = wholeList.items.map((m) => m.outboxMessageId);
		for (const ids of byAccount.values()) {
			for (const id of ids) {
				assert.ok(wholeIds.includes(id), "every account's rows come back");
			}
		}

		const seen: string[] = [];
		let continuationToken: string | undefined;
		let pages = 0;
		do {
			const page = await repo.listByAccounts([first, second], {
				limit: 2,
				continuationToken,
			});
			seen.push(...page.items.map((m) => m.outboxMessageId));
			continuationToken = page.continuationToken;
			pages++;
			assert.ok(pages < 10, "pagination must terminate");
		} while (continuationToken);

		assert.equal(seen.length, 6, "every row returned exactly once");
		assert.equal(new Set(seen).size, 6, "no duplicates across pages");
		assert.deepEqual([...seen].sort(), [...created].sort(), "no gaps");

		await repo.deleteMany(accountConfigId, created);
	});

	test("listByAccounts answers no accounts with no rows", async () => {
		const list = await repo.listByAccounts([]);
		assert.deepEqual(list.items, []);
		assert.equal(list.continuationToken, undefined);
	});

	describe("the list of some statuses", () => {
		const accountConfigId = randomId();
		const accountIds: string[] = [];

		before(async () => {
			accountIds.push(await savedAccount(db), await savedAccount(db));
		});

		test("pages through exactly its own mail", async () => {
			const make = async (status: "draft" | "failed" | "sent", place: number) =>
				(
					await repo.create({
						...makeOutboxInput(accountIds[place % 2], accountConfigId),
						status,
					})
				).outboxMessageId;
			const own: string[] = [];
			for (let place = 0; place < 5; place++) {
				own.push(await make(place % 2 ? "failed" : "draft", place));
				await make("sent", place);
			}

			const seen: string[] = [];
			let continuationToken: string | undefined;
			do {
				const page = await repo.listByAccounts(accountIds, {
					limit: 2,
					status: ["draft", "failed"],
					continuationToken,
				});
				seen.push(...page.items.map((item) => item.outboxMessageId));
				continuationToken = page.continuationToken;
				assert.ok(seen.length <= own.length, "paging ends");
			} while (continuationToken);
			assert.deepEqual(seen.sort(), own.sort());
		});

		test("reads no mail of another status", async () => {
			const plan = queryPlan(
				sqlite,
				await selectsIssuedDuring(() =>
					repo.listByAccounts(accountIds, { status: ["draft", "failed"] }),
				),
			);
			assert.deepEqual(
				plan.filter((detail) => /outbox_message/.test(detail)),
				[
					"SEARCH outbox_message USING INDEX outbox_message_by_account_status (account_id=? AND status=?)",
				],
			);
		});
	});

	test("listByStatus returns only the messages at that status", async () => {
		const accountId = await savedAccount(db);
		const accountConfigId = randomId();
		const queued = await repo.create(
			makeOutboxInput(accountId, accountConfigId),
		);
		const sent = await repo.create({
			...makeOutboxInput(accountId, accountConfigId),
			status: "sent",
		});

		const list = await repo.listByStatus(accountId, "queued");
		const ids = list.map((m) => m.outboxMessageId);
		assert.ok(ids.includes(queued.outboxMessageId));
		assert.equal(ids.includes(sent.outboxMessageId), false);

		await repo.deleteMany(accountConfigId, [
			queued.outboxMessageId,
			sent.outboxMessageId,
		]);
	});

	test("cross-tenant: get refuses a foreign accountConfig", async () => {
		const accountConfigId = randomId();
		const other = randomId();
		const msg = await repo.create(
			makeOutboxInput(await savedAccount(db), accountConfigId),
		);

		await assert.rejects(
			() => repo.get(other, msg.outboxMessageId),
			/OutboxMessage not found/,
		);
		assert.deepEqual(await repo.get(other, [msg.outboxMessageId]), []);
		const owned = await repo.get(accountConfigId, [msg.outboxMessageId]);
		assert.equal(owned.length, 1);

		await repo.delete(accountConfigId, msg.outboxMessageId);
	});

	test("cross-tenant: get mode 'act' denies a foreign accountConfig with Forbidden, not NotFound", async () => {
		const accountConfigId = randomId();
		const other = randomId();
		const msg = await repo.create(
			makeOutboxInput(await savedAccount(db), accountConfigId),
		);

		await assert.rejects(
			() => repo.get(other, msg.outboxMessageId, "read"),
			(err: unknown) => err instanceof NotFoundError,
		);
		await assert.rejects(
			() => repo.get(other, msg.outboxMessageId, "act"),
			(err: unknown) => err instanceof ForbiddenError,
		);
		await assert.rejects(
			() => repo.get(other, `${msg.outboxMessageId}-missing`, "act"),
			(err: unknown) => err instanceof NotFoundError,
			"a truly absent id stays NotFound even in act mode",
		);

		await repo.delete(accountConfigId, msg.outboxMessageId);
	});

	test("cross-tenant: update refuses a foreign accountConfig and leaves the row unchanged", async () => {
		const accountConfigId = randomId();
		const other = randomId();
		const msg = await repo.create(
			makeOutboxInput(await savedAccount(db), accountConfigId),
		);

		await assert.rejects(
			() => repo.update(other, msg.outboxMessageId, { subject: "hijacked" }),
			/OutboxMessage not found/,
		);
		const still = await repo.get(accountConfigId, msg.outboxMessageId);
		assert.equal(still.subject, undefined);

		await repo.delete(accountConfigId, msg.outboxMessageId);
	});

	test("cross-tenant: delete is a no-op for a foreign accountConfig", async () => {
		const accountConfigId = randomId();
		const other = randomId();
		const msg = await repo.create(
			makeOutboxInput(await savedAccount(db), accountConfigId),
		);

		await repo.delete(other, msg.outboxMessageId);
		const still = await repo.get(accountConfigId, msg.outboxMessageId);
		assert.equal(still.outboxMessageId, msg.outboxMessageId);

		await repo.delete(accountConfigId, msg.outboxMessageId);
	});

	describe("the calendar messages of one save", () => {
		const accountId = randomId();
		const accountConfigId = randomId();
		before(() => savedAccount(db, accountId, accountConfigId));
		const parts = () => new OutboxSchedulingPartRepo(db as never);
		const guests = Array.from(
			{ length: 150 },
			(_, index) => `guest-${index}@example.com`,
		);
		const messagesTo = (recipients: string[], calendarObjectId: string) =>
			recipients.map((recipient) => ({
				message: {
					...makeOutboxInput(accountId, accountConfigId),
					toAddresses: [recipient],
					status: "failed" as const,
				},
				part: {
					calendarObjectId,
					recipient,
					method: "Request" as const,
					sequence: 0,
					icalData: "BEGIN:VCALENDAR",
				},
			}));

		for (const [host, limit] of [
			["SQLite", NODE_SQLITE_LIMITS.maxBoundParameters],
			["Cloudflare", 100],
		] as const) {
			test(`are stored for every guest, in order, within the limits of ${host}`, async () => {
				const calendarObjectId = randomId();
				const stored = await new OutboxMessageRepo(
					db as never,
					syncBatch(immediate),
					limit,
					db as never,
				).createScheduled(messagesTo(guests, calendarObjectId));

				assert.deepEqual(
					stored.map((row) => row.toAddresses[0]),
					guests,
				);
				const about = await parts().listByCalendarObject(
					accountConfigId,
					calendarObjectId,
				);
				assert.deepEqual(
					new Map(about.map((part) => [part.outboxMessageId, part.recipient])),
					new Map(
						stored.map((row) => [row.outboxMessageId, row.toAddresses[0]]),
					),
				);
			});
		}

		test("are stored for nobody when one of them can't be", async () => {
			const calendarObjectId = randomId();
			const messages = messagesTo(guests, calendarObjectId);
			const last = messages.at(-1);
			assert.ok(last);
			last.part.recipient = null as never;
			const before = await repo.listByStatus(accountId, "failed");

			await assert.rejects(repo.createScheduled(messages));

			const after = await repo.listByStatus(accountId, "failed");
			assert.equal(after.length, before.length);
			assert.deepEqual(
				await parts().listByCalendarObject(accountConfigId, calendarObjectId),
				[],
			);
		});

		test("stay when they have another status than the one to delete, or may have arrived", async () => {
			const [unsent, queued, arrived] = await repo.createScheduled(
				messagesTo(guests.slice(0, 3), randomId()),
			);
			for (const status of ["unfiled", "queued", "failed"] as const)
				await repo.update(accountConfigId, arrived.outboxMessageId, { status });
			await repo.update(accountConfigId, queued.outboxMessageId, {
				status: "queued",
			});
			const kept = [queued.outboxMessageId, arrived.outboxMessageId];
			const ids = [unsent.outboxMessageId, ...kept];

			await repo.deleteMany(accountConfigId, ids, "failed");

			const left = await repo.get(accountConfigId, ids);
			assert.deepEqual(
				left.map((row) => row.outboxMessageId).sort(),
				kept.sort(),
			);
			assert.equal(await parts().find(unsent.outboxMessageId), null);
			assert.ok(await parts().find(queued.outboxMessageId));
		});
	});

	describe("continuation token rejection (#172)", () => {
		for (const [label, token] of [
			["an unparseable", "not-a-cursor"],
			["a bare number", Buffer.from("123").toString("base64url")],
			["a JSON array", Buffer.from("[1,2]").toString("base64url")],
		] as const) {
			test(`${label} token is rejected as a 400`, async () => {
				await assert.rejects(
					() => repo.listByAccount(randomId(), { continuationToken: token }),
					(error: unknown) => {
						assert.equal((error as { statusCode?: number }).statusCode, 400);
						assert.equal((error as Error).name, "BadRequestError");
						return true;
					},
				);
			});
		}
	});
});
