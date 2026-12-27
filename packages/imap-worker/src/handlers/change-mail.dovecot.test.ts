/**
 * Moves and erases in Remit while another mail program works on the same mail, on a
 * real mail server. Jobs run in any order, some twice, some never, and some lose their
 * answer.
 *
 *   IMAP_PORT=11143 node --env-file=../../localhost-test-unit.env --test \
 *     src/handlers/change-mail.dovecot.test.ts
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import { endLostChanges, eraseMails, moveMails } from "@remit/mailbox-service";
import { eml } from "@remit/mailbox-service/test-helpers/fake-imap";
import { ImapFlow } from "imapflow";
import { createConnectionPool } from "../connection-pool.js";
import { createConnectionScopeWithCredentials } from "../connection-scope.js";
import type { WorkerEvent } from "../events.js";
import { processEvent } from "../processor.js";
import { capturingLogger, openStore } from "../test-helpers/test-world.js";

const PORT = Number(process.env.IMAP_PORT ?? 0);
const SEEDS = (process.env.SEEDS ?? "1,2,3,4").split(",").map(Number);
const STEPS = Number(process.env.STEPS ?? 80);
const FOLDERS = ["INBOX", "Archive", "Junk", "Trash", "Projects"];
const TRIES = 3;

/** Mulberry32: the same seed gives the same run, as far as the server allows. */
const randomOf = (seed: number) => {
	let state = seed * 0x9e3779b9;
	const next = () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
	return {
		chance: (share: number) => next() < share,
		indexIn: (from: readonly unknown[]) => Math.floor(next() * from.length),
		pick: <T>(from: readonly T[]): T =>
			from[Math.floor(next() * from.length)] as T,
	};
};

/** The way the hosted version runs jobs, and the way a self-hosted server does. */
const HOSTS = [
	{
		name: "one connection, any order",
		size: 1,
		overflow: "Wait",
		isOrdered: false,
	},
	{
		name: "two connections, in order",
		size: 2,
		overflow: "Open",
		isOrdered: true,
	},
] as const;

let store: Awaited<ReturnType<typeof openStore>>;

describe("moving and erasing on a real mail server", {
	skip: PORT === 0,
}, () => {
	before(async () => {
		store = await openStore();
	});
	after(() => store.close());

	for (const host of HOSTS) {
		for (const seed of SEEDS) {
			it(`loses nothing, ${host.name}, seed ${seed}`, () => run(seed, host));
		}
	}
});

const run = async (seed: number, host: (typeof HOSTS)[number]) => {
	const { chance, indexIn, pick } = randomOf(seed);
	const username = `changes-${randomUUID()}`;
	const w = await store.world(undefined, {
		username,
		email: `${username}@example.com`,
		imapHost: "127.0.0.1",
		imapPort: PORT,
		imapTls: false,
		imapStartTls: false,
	});
	const { client, queue } = w;
	const { accountId } = w.account;

	const phone = new ImapFlow({
		host: "127.0.0.1",
		port: PORT,
		secure: false,
		auth: { user: username, pass: "app-password" },
		logger: false,
	});
	await phone.connect();
	await phone.mailboxCreate("Projects");

	/** Every mail that was ever delivered, by its subject. */
	const delivered = new Set<string>();
	/** Confirmed by the person, or erased on the phone. */
	const mayBeGone = new Set<string>();
	const counts = {
		moved: 0,
		erased: 0,
		phone: 0,
		lost: 0,
		dropped: 0,
		twice: 0,
		both: 0,
	};
	/** The moves of either program, by folder and number, with when each one ran. */
	const moves: { who: string; at: string; from: number; to: number }[] = [];
	const timed = async <T>(who: string, at: string, act: () => Promise<T>) => {
		const from = performance.now();
		return act().finally(() =>
			moves.push({ who, at, from, to: performance.now() }),
		);
	};
	/** Mails that both programs moved in the same moment. A server can copy those twice. */
	const movedByBoth = new Set<string>();
	const noteBoth = (subject: string, at: string) => {
		const same = moves.filter((move) => move.at === at);
		const isBoth = same.some((a) =>
			same.some((b) => a.who !== b.who && a.from < b.to && b.from < a.to),
		);
		if (isBoth) movedByBoth.add(subject);
	};
	const phoneMoves: { subject: string; at: string }[] = [];

	const deliver = async (folder: string) => {
		const subject = `mail ${delivered.size}`;
		delivered.add(subject);
		const raw = eml({
			...(chance(0.8) && { "Message-ID": `<${randomUUID()}@example.com>` }),
			From: "Friend <friend@example.com>",
			To: "Person <person@example.com>",
			Date: new Date(1_700_000_000_000 + delivered.size * 1000).toUTCString(),
			Subject: subject,
		});
		await phone.append(folder, raw);
	};
	const held = async (folder: string) => {
		const lock = await phone.getMailboxLock(folder);
		try {
			await phone.noop();
			const mails: { uid: number; subject: string }[] = [];
			for await (const { uid, envelope } of phone.fetch(
				"1:*",
				{ uid: true, envelope: true },
				{ uid: true },
			)) {
				mails.push({ uid, subject: envelope?.subject ?? "" });
			}
			return mails;
		} finally {
			lock.release();
		}
	};

	const pool = createConnectionPool(
		{ size: host.size, overflow: host.overflow },
		(account, credentials) => {
			const scope = createConnectionScopeWithCredentials(account, credentials);
			return {
				disconnect: () => scope.disconnect(),
				getConnection: async () => {
					const connection = await scope.getConnection();
					let path = "";
					return new Proxy(connection, {
						get(target, key) {
							const value = Reflect.get(target, key, target);
							if (typeof value !== "function") return value;
							if (key === "openBox") {
								return (...args: unknown[]) => {
									path = String(args[0]);
									return value.apply(target, args);
								};
							}
							if (key !== "moveMessages" && key !== "deleteMessages") {
								return value.bind(target);
							}
							return async (...args: unknown[]) => {
								const breaks = isBusy && chance(0.2);
								if (breaks && chance(0.5)) {
									counts.lost += 1;
									throw new Error("the connection closed before the command");
								}
								const answer = await timed(
									"remit",
									`${path}/${(args[0] as number[]).join(",")}`,
									() => value.apply(target, args),
								);
								if (!breaks) return answer;
								counts.lost += 1;
								throw new Error("the connection closed after the command");
							};
						},
					});
				},
			};
		},
	);
	const ctx = w.ctx({ pool, log: capturingLogger([]) });

	let isBusy = true;
	const waiting: { event: WorkerEvent; tries: number }[] = [];
	const isRunning = new Set<unknown>();
	const takeJobs = () => {
		for (const { body } of queue.sent.splice(0)) {
			if (body.type === "SYNC_MESSAGE_BODY") continue;
			const isChange = body.type === "MOVE_MAIL" || body.type === "ERASE_MAIL";
			if (isChange && isBusy && chance(0.05)) {
				counts.dropped += 1;
				continue;
			}
			waiting.push({ event: body as unknown as WorkerEvent, tries: 1 });
		}
	};
	/** Runs one job that waits, or answers that there is none. */
	const work = async (): Promise<boolean> => {
		takeJobs();
		// A queue in order hands out one job at a time.
		if (host.isOrdered && isRunning.size > 0) return false;
		const at = host.isOrdered ? 0 : indexIn(waiting);
		const [job] = waiting.splice(at, 1);
		if (!job) return false;
		isRunning.add(job);
		if (isBusy && chance(0.1)) {
			counts.twice += 1;
			waiting.push({ ...job });
		}
		await processEvent(job.event, ctx, job.tries, async () => TRIES)
			.catch((error: unknown) => {
				if (job.tries >= TRIES && !isBusy) throw error;
				const again = { event: job.event, tries: job.tries + 1 };
				if (job.tries >= TRIES) return;
				if (host.isOrdered) waiting.unshift(again);
				else waiting.push(again);
			})
			.finally(() => isRunning.delete(job));
		return true;
	};

	const event = (type: string, rest: object = {}) =>
		waiting.push({
			event: {
				type,
				accountId,
				eventId: randomUUID(),
				timestamp: Date.now(),
				...rest,
			} as unknown as WorkerEvent,
			tries: 1,
		});

	for (const folder of FOLDERS) {
		for (let n = 0; n < 5; n += 1) await deliver(folder);
	}
	event("SYNC_MAILBOXES", { explicitRequest: true });
	while (await work());

	const folders = new Map<string, MailboxItem>(
		(await client.mailbox.listAllByAccount(accountId)).map((f) => [
			f.fullPath,
			f,
		]),
	);
	const idOf = (path: string) => folders.get(path)?.mailboxId as string;
	const subjects = new Map<string, string>();
	const listing = async (path: string) => {
		const rows = await client.threadMessage.listByMailbox(
			w.account.accountConfigId,
			idOf(path),
			{ limit: 500 },
		);
		for (const row of rows.items)
			subjects.set(row.messageId, row.subject ?? "");
		return rows.items.filter((row) => !row.isDeleted);
	};
	const deps = {
		message: client.message,
		mailbox: client.mailbox,
		queue: queue.fifo,
	} as Parameters<typeof moveMails>[0];

	const person = async () => {
		if (chance(0.3)) {
			const inTrash = await listing("Trash");
			const chosen = chance(0.3) ? inTrash : inTrash.slice(0, 1);
			for (const { subject } of chosen) mayBeGone.add(subject ?? "");
			const erased = await eraseMails(
				deps,
				accountId,
				idOf("Trash"),
				chosen.map(({ messageId }) => messageId),
			);
			counts.erased += erased.length;
			return;
		}
		const chosen = await listing(pick(FOLDERS));
		if (chosen.length === 0) return;
		const { messageId } = pick(chosen);
		const to = chance(0.4) ? "Trash" : pick(FOLDERS);
		await moveMails(deps, accountId, [messageId], { to: idOf(to) });
		counts.moved += 1;
	};

	const otherProgram = async () => {
		counts.phone += 1;
		if (chance(0.25)) return deliver(pick(FOLDERS));
		const from = pick(FOLDERS);
		const mails = await held(from);
		if (mails.length === 0) return;
		const { uid, subject } = pick(mails);
		const lock = await phone.getMailboxLock(from);
		try {
			if (chance(0.15)) {
				mayBeGone.add(subject);
				await phone.messageDelete(String(uid), { uid: true });
				return;
			}
			const to = pick(FOLDERS.filter((folder) => folder !== from));
			phoneMoves.push({ subject, at: `${from}/${uid}` });
			const moved = await timed("phone", `${from}/${uid}`, () =>
				phone.messageMove(String(uid), to, { uid: true }),
			);
			// It was there when the phone took it, so what was confirmed before no longer
			// counts.
			if (typeof moved === "object" && moved.uidMap?.has(uid))
				mayBeGone.delete(subject);
		} finally {
			lock.release();
		}
	};

	let isOpen = true;
	const worker = async () => {
		while (isOpen || waiting.length > 0 || queue.sent.length > 0) {
			if (!(await work())) await new Promise(setImmediate);
		}
	};
	const workers = [worker(), worker()];
	const repeat = async (act: () => Promise<void>) => {
		for (let step = 0; step < STEPS; step += 1) {
			await act();
			if (chance(0.3))
				event("SYNC_MESSAGES", { mailboxId: idOf(pick(FOLDERS)) });
		}
	};
	await Promise.all([repeat(person), repeat(otherProgram)]).finally(() => {
		isBusy = false;
		isOpen = false;
	});
	await Promise.all(workers);
	await endLostChanges(deps, accountId, FOLDERS.map(idOf), Date.now());
	while (await work());
	for (let round = 0; round < 3; round += 1) {
		for (const folder of FOLDERS)
			event("SYNC_MESSAGES", { mailboxId: idOf(folder) });
		while (await work());
	}

	for (const { subject, at } of phoneMoves) noteBoth(subject, at);
	counts.both = movedByBoth.size;
	const onServer = new Map<string, string>();
	for (const folder of FOLDERS) {
		const server = (await held(folder)).map(({ subject }) => subject).sort();
		const listed = (await listing(folder))
			.map(({ subject }) => subject ?? "")
			.sort();
		for (const subject of server) {
			assert.ok(
				!onServer.has(subject) || movedByBoth.has(subject),
				`${subject} is there once`,
			);
			onServer.set(subject, folder);
		}
		assert.deepEqual(listed, server, `${folder} lists what the server has`);
		const rows = await client.message.listAllByMailbox(idOf(folder));
		assert.equal(rows.length, server.length, `${folder} has no other rows`);
		assert.ok(
			rows.every(({ status }) => status === "active"),
			`nothing waits in ${folder}`,
		);
	}
	const missing = [...delivered].filter((subject) => !onServer.has(subject));
	assert.deepEqual(
		missing.filter((subject) => !mayBeGone.has(subject)),
		[],
		"no mail is gone that nobody erased",
	);
	await phone.logout();
	console.log(
		JSON.stringify({
			seed,
			host: host.name,
			...counts,
			delivered: delivered.size,
			gone: missing.length,
		}),
	);
};
