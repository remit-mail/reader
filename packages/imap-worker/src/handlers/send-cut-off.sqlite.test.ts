/**
 * A send and the filing of its copy, cut off at every step, on one database and
 * two mail servers. The queue offers each job again until a delivery ends it, and
 * then hands it to the dead letters.
 */
import assert from "node:assert/strict";
import net from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { mayHaveArrived, type OutboxMessageItem } from "@remit/data-ports";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	AccountAuthType,
	MailboxSpecialUse,
	OutboxMessageStatus,
} from "@remit/domain-enums";
import { serializeEncryptedPayload } from "@remit/secrets-service";
import {
	type FakeSmtp,
	type FakeSmtpOptions,
	startFakeSmtp,
} from "@remit/smtp-service/test-fake-smtp";
import { buildDataPortsFromEnv } from "@remit/smtp-worker/data-ports";
import {
	handleDeadSendMessage,
	handleSendMessage,
	type SendMessageContext,
	type SendMessageEvent,
} from "@remit/smtp-worker/process";
import type { AppendSentMessageEvent } from "../events.js";
import { MadeUpProvider, PROVIDER } from "../test-helpers/made-up-provider.js";
import { openStore, type World } from "../test-helpers/test-world.js";
import { handleAppendSentMessage } from "./append-sent-message.js";

const { queued, sending, sent, unfiled, failed, draft } = OutboxMessageStatus;
const DELIVERIES = 3;

/** Who puts the copy in Sent: remit, or the server that took the mail. */
const FILED_BY = ["Remit", "TheServer"] as const;
type FiledBy = (typeof FILED_BY)[number];

const madeUp = new MadeUpProvider().listed();
const providers: SendMessageContext["providers"] = async () => [
	{
		...madeUp,
		provider: {
			...madeUp.provider,
			mail: { savesSentCopy: true },
		} as typeof madeUp.provider,
	},
];

let store: Awaited<ReturnType<typeof openStore>>;
let smtp: FakeSmtp;
let ports: SendMessageContext["ports"];
const answers: FakeSmtpOptions = {};

before(async () => {
	store = await openStore(providers);
	smtp = await startFakeSmtp(answers);
	ports = await buildDataPortsFromEnv();
});

beforeEach(() => {
	delete answers.dataFinalResponse;
	delete answers.beforeFinalResponse;
});

after(() => {
	smtp.close();
	store.close();
});

/** Runs around each call that leaves a worker, which is where it can be cut off. */
type Around = (call: () => Promise<unknown>) => Promise<unknown>;

const stepping = <T extends object>(target: T, around: Around): T =>
	new Proxy(target, {
		get: (_, key) => {
			const member = Reflect.get(target, key);
			return typeof member === "function"
				? (...args: unknown[]) => around(async () => member.apply(target, args))
				: member;
		},
	});

const steppingAll = <T extends object>(targets: T, around: Around): T =>
	Object.fromEntries(
		Object.entries(targets).map(([key, target]) => [
			key,
			stepping(target, around),
		]),
	) as T;

const straight: Around = (call) => call();

const startSend = async (filedBy: FiledBy) => {
	smtp.mails.length = 0;
	const w: World = await store.world(
		undefined,
		filedBy === "Remit"
			? {}
			: {
					authType: AccountAuthType.Oauth,
					provider: PROVIDER,
					passwordHash: undefined,
					oauthRefreshTokenHash: JSON.stringify(
						serializeEncryptedPayload(
							await store.client.secrets.encrypt("a-token"),
						),
					),
				},
	);
	const { accountId, accountConfigId } = w.account;
	if (filedBy === "Remit") {
		await w.folder("Sent", { specialUse: MailboxSpecialUse.Sent });
	} else {
		w.imap.addFolder("Sent", { attributes: ["\\Sent"] });
	}
	await w.client.account.update(accountId, {
		smtpEnabled: true,
		smtpHost: "smtp.example.invalid",
		smtpPort: 587,
		smtpTls: false,
	});
	const tokens = {
		getAccessToken: async () => ({
			accessToken: "a-token",
			expiresAt: 0,
			grantedScopes: [],
		}),
	};
	const { outbox } = await w.draft();
	const { outboxMessageId } = outbox;
	await w.client.outboxQueue.send(accountConfigId, outboxMessageId);
	const [order] = w.queued() as unknown as SendMessageEvent[];
	assert.ok(order);
	const filing = recordingQueue();

	const mails = (): string[] => (answers.dataFinalResponse ? [] : smtp.mails);
	let atTheServer = 0;
	const file = async (
		around: Around,
		receiveCount: number,
		job = 0,
	): Promise<void> => {
		if (filedBy === "TheServer") {
			for (const mail of mails().slice(atTheServer)) {
				w.imap.deliver("Sent", Buffer.from(`${mail}\r\n`));
				atTheServer += 1;
			}
		}
		const { outboxMessage, outboxAttachment, outboxSchedulingPart } = w.client;
		await handleAppendSentMessage(
			filing.sent[job]?.body as unknown as AppendSentMessageEvent,
			w.ctx({
				oauth: tokens,
				client: Object.assign(Object.create(w.client), {
					...steppingAll(
						{ outboxMessage, outboxAttachment, outboxSchedulingPart },
						around,
					),
				}),
			}),
			receiveCount,
		);
	};
	return {
		w,
		filing,
		mails,
		file,
		/** Each delivery is in a process of its own, unless it gets the turns of another. */
		send: (
			around: Around,
			receiveCount: number,
			turns: SendMessageContext["turns"] = new Map(),
		): Promise<void> =>
			handleSendMessage(
				order,
				{
					ports: steppingAll(ports, around),
					secrets: w.client.secrets,
					storage: w.client.storage,
					messageManagement: stepping(filing, around),
					tokenService: tokens,
					providers,
					getSocket: (_request, callback) => {
						callback(null, { connection: net.connect(smtp.port, "127.0.0.1") });
					},
					maxAttempts: DELIVERIES,
					turns,
					recordSmtpFailure: () => {},
				},
				receiveCount,
			),
		deadLetter: (turns: SendMessageContext["turns"] = new Map()) =>
			handleDeadSendMessage(order, { ports, turns }),
		pressSend: () =>
			w.client.outboxQueue.send(accountConfigId, outboxMessageId),
		row: (): Promise<OutboxMessageItem | null> =>
			w.client.outboxMessage
				.get(accountConfigId, outboxMessageId)
				.catch(() => null),
		copies: () => w.imap.messages("Sent").length,
	};
};
type Send = Awaited<ReturnType<typeof startSend>>;

const ends = (delivery: Promise<void>): Promise<boolean> =>
	delivery.then(
		() => true,
		() => false,
	);

/** What the queues still do once a first delivery is over. */
const finish = async (
	send: Send,
	{ isOver, fileFirst }: { isOver: boolean; fileFirst: boolean },
): Promise<void> => {
	const fileAll = async () => {
		if (send.filing.sent.length === 0) return;
		for (let count = 1; count <= DELIVERIES; count += 1)
			if (await ends(send.file(straight, count))) return;
	};
	const sendAll = async () => {
		if (isOver) return;
		for (let count = 2; count <= DELIVERIES; count += 1)
			if (await ends(send.send(straight, count))) return;
		await send.deadLetter();
	};
	if (fileFirst) await fileAll();
	await sendAll();
	await fileAll();
};

/** One mail at most, and the person sees each one that is not in Sent. */
const assertOnceAndSeen = async (send: Send): Promise<void> => {
	const row = await send.row();
	const mails = send.mails().length;
	assert.ok(mails <= 1, `${mails} mails went out`);
	assert.ok(send.filing.sent.length <= 1);
	if (!row) {
		assert.deepEqual([mails, send.copies()], [1, 1]);
		return;
	}
	assert.ok(mails === 0 || mayHaveArrived(row));
	// Only a queue whose answer got lost has the job and this row.
	const isToldNotFiled = row.status === unfiled && row.sentAt !== undefined;
	assert.ok(send.filing.sent.length === 0 || isToldNotFiled);
	const isKeptByServer = row.status === sent && row.appendedUid === -2;
	if (isKeptByServer) return;
	assert.ok(row.lastError, `${row.status} says why`);
	if (row.status !== unfiled) {
		assert.equal(row.status, failed);
		assert.equal(mails, 0);
	}
};

/** How a worker is cut off around one call. */
const CUTS: Record<string, Around> = {
	"stops after": async (call) => {
		await call();
		return new Promise(() => {});
	},
	"gets an error instead of": () => Promise.reject(new Error("cut off")),
	"loses the answer of": async (call) => {
		await call();
		throw new Error("cut off");
	},
};

/** Cuts at the given call, and says whether the work got that far. */
const cutAt = async (
	step: number,
	cut: Around,
	run: (around: Around) => Promise<void>,
): Promise<{ isOver: boolean; reached: boolean }> => {
	let calls = 0;
	let onCut = () => {};
	const isCut = new Promise<void>((resolve) => {
		onCut = resolve;
	});
	const isOver = await Promise.race([
		ends(
			run((call) => {
				calls += 1;
				if (calls !== step) return call();
				return cut(async () => {
					const answer = await call();
					// A stop ends the race. An error is the worker's to handle first.
					if (cut === CUTS["stops after"]) onCut();
					return answer;
				});
			}),
		),
		isCut.then(() => false),
	]);
	return { isOver, reached: calls >= step };
};

for (const filedBy of FILED_BY) {
	describe(`a send whose copy ${filedBy} files`, () => {
		for (const [name, cut] of Object.entries(CUTS)) {
			it(`sends once when the send worker ${name} any of its calls`, async () => {
				for (const fileFirst of [true, false]) {
					for (let step = 1, reached = true; reached; step += 1) {
						const send = await startSend(filedBy);
						const first = await cutAt(step, cut, (around) =>
							send.send(around, 1),
						);
						reached = first.reached;
						await finish(send, { ...first, fileFirst });
						await assertOnceAndSeen(send);
					}
				}
			});

			it(`files it when the job for Sent ${name} any of its calls`, async () => {
				for (let step = 1, reached = true; reached; step += 1) {
					const send = await startSend(filedBy);
					await send.send(straight, 1);
					const first = await cutAt(step, cut, (around) =>
						send.file(around, 1),
					);
					reached = first.reached;
					if (!first.isOver) {
						await finish(send, { isOver: true, fileFirst: true });
					}
					const row = await send.row();
					if (row && cut !== CUTS["stops after"]) {
						assert.equal(filedBy, "Remit");
						const isFiled = send.copies() === 1;
						assert.equal(row.status, isFiled ? sent : unfiled);
					} else assert.equal(row, null);
					assert.equal(send.mails().length, 1);
					if (cut !== CUTS["stops after"]) assert.ok(send.copies() <= 1);
					// A stop between the copy and the note of it can't be told from a
					// copy that never came.
					else assert.ok([1, 2].includes(send.copies()));
				}
			});
		}

		for (const refusal of [undefined, "451 4.3.0 Try later\r\n"]) {
			it(`sends once when others come during any call and the server says ${refusal ? "later" : "yes"}`, async () => {
				const others: Record<string, (send: Send) => Promise<void>> = {
					"another delivery": (send) => send.send(straight, 2),
					"the last delivery": (send) => send.send(straight, DELIVERIES),
					"the dead letter": (send) => send.deadLetter(),
					"the job for Sent": (send) =>
						send.filing.sent.length === 0
							? Promise.reject(new Error("not queued yet"))
							: send.file(straight, 1),
				};
				answers.dataFinalResponse = refusal;
				for (const [other, run] of Object.entries(others)) {
					for (let step = 1, calls = step; calls >= step; step += 1) {
						const send = await startSend(filedBy);
						calls = 0;
						let endedByOther = false;
						const first = await ends(
							send.send(async (call) => {
								calls += 1;
								const isHere = calls === step;
								const answer = await call();
								if (isHere) {
									const ended = await ends(run(send));
									endedByOther = ended && other !== "the job for Sent";
								}
								return answer;
							}, 1),
						);
						await finish(send, {
							isOver: first || endedByOther,
							fileFirst: false,
						});
						await assertOnceAndSeen(send);
						// The one that sent the mail has the last word.
						if (first && send.mails().length === 1)
							assert.equal(await send.row(), null, other);
					}
				}
			});
		}
	});
}

describe("a send that is busy when others arrive in the same process", () => {
	/** Runs `whenBusy` while the first attempt is at `step`, and ends all of it. */
	const overlap = async (
		send: Send,
		step: number | "the last answer",
		whenBusy: () => Promise<void>,
	): Promise<boolean> => {
		const turns: SendMessageContext["turns"] = new Map();
		const later: Promise<unknown>[] = [];
		const arrive = async () => {
			later.push(
				ends(send.send(straight, 2, turns)),
				ends(send.deadLetter(turns)),
			);
			// Time for them to get to the row, if they don't wait.
			await setTimeout(5);
			await whenBusy();
		};
		let calls = 0;
		if (step === "the last answer") answers.beforeFinalResponse = arrive;
		await send.send(
			async (call) => {
				calls += 1;
				const isHere = calls === step;
				const answer = await call();
				if (isHere) await arrive();
				return answer;
			},
			1,
			turns,
		);
		await Promise.all(later);
		return later.length > 0;
	};

	it("keeps its claim at any of its calls, and sends once", async () => {
		for (let step = 1, reached = true; reached; step += 1) {
			const send = await startSend("Remit");
			reached = await overlap(send, step, async () => {
				const { status } = (await send.row()) ?? assert.fail();
				assert.notEqual(status, unfiled);
			});
			await send.file(straight, 1);

			assert.equal(send.mails().length, 1);
			assert.equal(await send.row(), null);
		}
	});

	it("keeps its claim while the server's last answer is on its way", async () => {
		const send = await startSend("Remit");

		await overlap(send, "the last answer", async () => {
			assert.equal((await send.row())?.status, sending);
			await assert.rejects(() => send.pressSend());
		});
		await send.file(straight, 1);

		assert.equal(send.filing.sent.length, 1);
		assert.equal(send.mails().length, 1);
		assert.equal(await send.row(), null);
	});
});

describe("a mail that the person changes after its send was given up on", () => {
	const changes: Record<
		string,
		[(send: Send) => Promise<unknown>, OutboxMessageItem["status"]]
	> = {
		"another text": [
			({ w, filing }) =>
				w.client.outboxQueue.updateDraft(
					w.account.accountConfigId,
					String(filing.sent[0]?.body.outboxMessageId),
					{ textBody: "See you on Friday." },
				),
			draft,
		],
		"another file": [
			({ w, filing }) =>
				w.client.outboxAttachment.mint({
					accountConfigId: w.account.accountConfigId,
					outboxMessageId: String(filing.sent[0]?.body.outboxMessageId),
					filename: "late.csv",
					contentType: "text/csv",
					sizeBytes: 4,
				}),
			unfiled,
		],
		"another order to send": [
			({ w, filing }) =>
				w.client.outboxQueue.send(
					w.account.accountConfigId,
					String(filing.sent[0]?.body.outboxMessageId),
				),
			queued,
		],
	};
	for (const [change, [make, status]] of Object.entries(changes)) {
		it(`doesn't take the old result after ${change}`, async () => {
			const send = await startSend("Remit");
			// The write of the result never comes, and a later delivery finds the claim.
			await cutAt(1, CUTS["stops after"] as Around, (around) =>
				send.send(async (call) => {
					const answer = await call();
					return send.filing.sent.length > 0
						? around(async () => answer)
						: answer;
				}, 1),
			);
			assert.equal((await send.row())?.status, sending);
			await send.send(straight, 2);
			assert.equal((await send.row())?.status, unfiled);

			await make(send);
			await send.file(straight, 1);

			assert.equal((await send.row())?.status, status);
			assert.equal(send.copies(), 0);
		});
	}

	it("is filed by the job of its own send, and not by the one before", async () => {
		const send = await startSend("Remit");
		await send.send(straight, 1);
		const { accountConfigId } = send.w.account;
		const { outboxMessageId } = (await send.row()) ?? assert.fail();
		await send.w.client.outboxMessage.update(accountConfigId, outboxMessageId, {
			status: queued,
		});
		await send.send(straight, 1);

		await send.file(straight, 1, 0);
		assert.equal((await send.row())?.status, sent);
		assert.equal(send.copies(), 0);
		await send.file(straight, 1, 1);

		assert.equal(await send.row(), null);
		assert.equal(send.copies(), 1);
	});
});
