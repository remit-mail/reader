import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { updateAccountFor } from "@remit/backend/account-operations";
import { openStore } from "../test-helpers/test-world.js";

const RUNNER = fileURLToPath(new URL("./runner.ts", import.meta.url));

let store: Awaited<ReturnType<typeof openStore>>;
const heartbeats = mkdtempSync(join(tmpdir(), "scheduler-heartbeat-"));

const queueServer = createServer(async (request, response) => {
	const form = new URLSearchParams(await text(request));
	const body = form.get("MessageBody") ?? "";
	const md5 = createHash("md5").update(body).digest("hex");
	response.setHeader("content-type", "text/xml");
	response.end(
		`<SendMessageResponse><SendMessageResult><MessageId>1</MessageId><MD5OfMessageBody>${md5}</MD5OfMessageBody></SendMessageResult></SendMessageResponse>`,
	);
});

before(async () => {
	store = await openStore();
	queueServer.listen(0, "127.0.0.1");
	await once(queueServer, "listening");
});

after(() => {
	queueServer.close();
	store.close();
	rmSync(heartbeats, { recursive: true, force: true });
});

/** Starts the scheduler as a server does, and stops it after its first round. */
const startScheduler = async (): Promise<void> => {
	const { port } = queueServer.address() as AddressInfo;
	const queueUrls = Object.keys(process.env)
		.filter((name) => name.startsWith("SQS_QUEUE_URL"))
		.map((name) => [name, `http://127.0.0.1:${port}/0/${name}`]);
	const prefix = join(heartbeats, "scheduler");
	const child = spawn(process.execPath, ["--import", "tsx", RUNNER], {
		env: {
			...process.env,
			...Object.fromEntries(queueUrls),
			DATA_BACKEND: "sqlite",
			SQS_ACCESS_KEY_ID: "local",
			SQS_SECRET_ACCESS_KEY: "local",
			WORKER_HEARTBEAT_PREFIX: prefix,
		},
		stdio: ["ignore", "pipe", "inherit"],
	});
	const output = text(child.stdout);
	const exited = once(child, "exit");
	const deadline = Date.now() + 60_000;
	while (!existsSync(`${prefix}.tick`) && child.exitCode === null) {
		if (Date.now() > deadline) break;
		await delay(100);
	}
	const finishedRound = existsSync(`${prefix}.tick`);
	child.kill("SIGKILL");
	await exited;
	assert.ok(finishedRound, `no round was finished:\n${await output}`);
};

describe("starting the scheduler", () => {
	it("keeps an account that was switched off, and it can be switched on again", async () => {
		const { client, account, draft } = await store.world();
		const { accountId, accountConfigId } = account;
		await updateAccountFor(client, accountConfigId, accountId, {
			isActive: false,
			signaturePlainText: "Regards",
		});
		const { outbox } = await draft();
		const read = async () => ({
			account: await client.account.get(accountId),
			settings:
				await client.accountSetting.listByAccountConfig(accountConfigId),
			draft: await client.outboxMessage.get(
				accountConfigId,
				outbox.outboxMessageId,
			),
		});
		const switchedOff = await read();

		await startScheduler();

		assert.deepEqual(await read(), switchedOff);
		const { isActive } = await updateAccountFor(
			client,
			accountConfigId,
			accountId,
			{ isActive: true },
		);
		assert.equal(isActive, true);
	});
});
