import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import type {
	AccountExportRequestResponse,
	CreateExportResponse,
	QuarantineListResponse,
} from "@remit/api-openapi-types";
import type { QuarantineItem } from "@remit/data-ports";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	QuarantineFailureCode,
	QuarantineFailureStage,
	SyncWarningStage,
} from "@remit/domain-enums";
import {
	openSqliteDatabases,
	sqliteDatabasePathsFromEnv,
} from "@remit/drizzle-service";
import { savedFolder } from "@remit/drizzle-service/test-sqlite";
import { createFilesystemStorageService } from "@remit/storage-service/filesystem";
import type { Context } from "openapi-backend";
import { testApiConfig } from "../config/test-config.js";
import type { RemitClient } from "../service/data-client.js";
import type { QueueName } from "../service/queues.js";
import type { DeleteSignIn, HandlerContext } from "../types.js";
import { createCalendarSqliteClient } from "./calendar-sqlite-fixture.js";
import { MeOperations } from "./me.js";

const listQuarantine = (
	context: Context,
	ctx: HandlerContext<QueueName>,
): Promise<QuarantineListResponse> =>
	MeOperations.MeOperations_listQuarantine(
		context,
		ctx,
	) as Promise<QuarantineListResponse>;

const callerOf = (sub: string): HandlerContext<QueueName> => ({
	client,
	config: testApiConfig(),
	identity: {
		kind: "user",
		accountConfigId: deriveAccountConfigId(sub),
		sub,
		email: `${sub}@example.com`,
	},
});

let client: RemitClient;
let cleanup: () => void;

const quarantine = (
	sub: string,
	uid: number,
	failureCode: QuarantineItem["failureCode"] = QuarantineFailureCode.UnreadableBody,
) =>
	client.quarantine.upsert({
		accountConfigId: deriveAccountConfigId(sub),
		accountId: `acct-${sub}`,
		mailboxId: `mbx-${sub}`,
		uidValidity: 1_712_000_000,
		uid,
		mailboxPath: "INBOX",
		quarantinedAt: uid,
		attempts: 3,
		failureStage: QuarantineFailureStage.BodyParse,
		failureCode,
		failureMessage: "multipart boundary was never closed",
		workerVersion: "worker 1.0.0",
	});

const failRounds = async (
	sub: string,
	uids: number[],
	rounds: number,
	at: number,
) => {
	const now = mock.method(Date, "now", () => at);
	for (let round = 0; round < rounds; round++) {
		await client.syncWarning.recordFailures(
			uids.map((uid) => ({
				accountConfigId: deriveAccountConfigId(sub),
				accountId: `acct-${sub}`,
				mailboxId: `mbx-${sub}`,
				uidValidity: 1_712_000_000,
				uid,
				stage: SyncWarningStage.Header,
			})),
		);
	}
	now.mock.restore();
};

before(async () => {
	({ client, cleanup } = await createCalendarSqliteClient());
	const { mail, close } = await openSqliteDatabases(
		sqliteDatabasePathsFromEnv(),
	);
	for (const sub of [
		"me-caller",
		"me-stranger",
		"warn-caller",
		"warn-stranger",
		"warn-flood",
	]) {
		await savedFolder(mail, `mbx-${sub}`);
	}
	await close();
});

after(() => {
	cleanup();
});

describe("MeOperations_listQuarantine", () => {
	it("lists the caller's quarantined messages to report and nobody else's", async () => {
		await quarantine("me-caller", 40217);
		await quarantine("me-caller", 40218, QuarantineFailureCode.TooLarge);
		await quarantine("me-stranger", 99);

		const response = await listQuarantine({} as Context, callerOf("me-caller"));

		assert.deepEqual(
			response.entries.map((entry) => [entry.accountId, entry.uid]),
			[["acct-me-caller", 40217]],
		);
	});
});

describe("MeOperations_listQuarantine warnings", () => {
	it("returns the caller's warnings at three attempts or more, newest first", async () => {
		await failRounds("warn-caller", [1], 3, 1_000);
		await failRounds("warn-caller", [2], 4, 2_000);
		await failRounds("warn-caller", [3], 2, 3_000);
		await failRounds("warn-stranger", [4], 3, 4_000);

		const response = await listQuarantine(
			{} as Context,
			callerOf("warn-caller"),
		);

		assert.deepEqual(
			response.warnings.map((warning) => [warning.uid, warning.attempts]),
			[
				[2, 4],
				[1, 3],
			],
		);
		assert.equal(response.warningsTotal, 2);
	});

	it("caps the list at 200 and counts every surfaced warning", async () => {
		const uids = Array.from({ length: 201 }, (_, index) => index + 1);
		await failRounds("warn-flood", uids, 3, 5_000);

		const response = await listQuarantine(
			{} as Context,
			callerOf("warn-flood"),
		);

		assert.equal(response.warnings.length, 200);
		assert.equal(response.warningsTotal, 201);
	});
});

describe("MeOperations_getExport", () => {
	const getExport = (sub: string, exportId: string) =>
		MeOperations.MeOperations_getExport(
			{ request: { params: { exportId } } } as unknown as Context,
			{
				...callerOf(sub),
				client: {
					...client,
					storage: createFilesystemStorageService("/unused", {
						origin: "https://reader.test/",
						signingSecret: "s".repeat(32),
					}),
				},
			},
		) as Promise<AccountExportRequestResponse>;

	const requestExport = async (sub: string): Promise<string> => {
		const { accountConfigId } = await ensureAccountConfig(
			client.accountConfig,
			deriveAccountConfigId(sub),
		);
		const request = await client.accountExportRequest.create({
			accountConfigId,
			userId: sub,
			state: "Pending",
		});
		return request.accountExportRequestId;
	};

	it("hands the owner a download link once the copy is ready, and nobody else", async () => {
		const exportId = await requestExport("export-owner");
		assert.equal(
			(await getExport("export-owner", exportId)).downloadUrl,
			undefined,
		);

		const objectKey = `exports/${deriveAccountConfigId("export-owner")}/${exportId}/export.zip`;
		await client.accountExportRequest.update(exportId, {
			state: "Ready",
			objectKey,
		});

		const { downloadUrl } = await getExport("export-owner", exportId);
		assert.ok(downloadUrl);
		const url = new URL(downloadUrl);
		assert.equal(url.origin, "https://reader.test");
		assert.equal(url.pathname, `/content/${objectKey}`);

		await assert.rejects(getExport("export-stranger", exportId), {
			name: "NotFoundError",
		});
	});

	it("says how many mails are missing, and drops the error of an earlier try", async () => {
		const exportId = await requestExport("export-retried");
		await client.accountExportRequest.update(exportId, {
			state: "Failed",
			errorMessage: "the disk was full",
		});
		const failed = await getExport("export-retried", exportId);
		assert.equal(failed.errorMessage, "the disk was full");

		await client.accountExportRequest.update(exportId, {
			state: "Ready",
			missingMailCount: 2,
		});

		const ready = await getExport("export-retried", exportId);
		assert.equal(ready.state, "Ready");
		assert.equal(ready.missingMailCount, 2);
		assert.equal(ready.errorMessage, undefined);
	});

	it("ends at once for somebody without a mail account", async () => {
		const { exportId } = (await MeOperations.MeOperations_createExport(
			{} as Context,
			callerOf("export-without-account"),
		)) as CreateExportResponse;

		const { state, errorMessage } = await getExport(
			"export-without-account",
			exportId,
		);
		assert.equal(state, "Failed");
		assert.equal(
			errorMessage,
			"There is no mail account, so there is nothing to copy.",
		);
	});

	it("copies the mail of an account that no longer syncs mail", async () => {
		const sub = "export-calendar-only";
		const { accountConfigId } = await ensureAccountConfig(
			client.accountConfig,
			deriveAccountConfigId(sub),
		);
		await client.account.create({
			accountConfigId,
			username: sub,
			email: `${sub}@example.com`,
			passwordHash: "",
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			smtpEnabled: false,
			smtpPort: 587,
			isActive: true,
			connectionState: "authenticated",
			syncedServices: ["Calendar"],
		});
		const send = mock.fn(async () => {});

		const { exportId } = (await MeOperations.MeOperations_createExport(
			{} as Context,
			{
				...callerOf(sub),
				client: {
					...client,
					queues: {
						...client.queues,
						accountFanout: { ...client.queues.accountFanout, send },
					},
				},
			},
		)) as CreateExportResponse;

		assert.equal((await getExport(sub, exportId)).state, "Pending");
		assert.equal(send.mock.callCount(), 1);
	});
});

describe("MeOperations_deleteMe", () => {
	const deleteMe = async (
		sub: string,
		deleteSignIn: DeleteSignIn = async () => {},
		queue = recordingQueue(),
	) => {
		const answer = await MeOperations.MeOperations_deleteMe(
			{
				request: {
					query: {},
					requestBody: { confirmEmail: `${sub}@example.com` },
				},
			} as unknown as Context,
			{
				...callerOf(sub),
				deleteSignIn,
				client: {
					...client,
					queues: { ...client.queues, accountFanout: queue },
				},
			},
		);
		return { answer, jobs: queue.sent.map(({ body }) => body) };
	};

	it("starts the removal of somebody who never added a mailbox, also when asked again", async () => {
		const sub = "delete-without-mailbox";
		const accountConfigId = deriveAccountConfigId(sub);

		for (const _ of ["asked", "asked again"]) {
			assert.deepEqual(await deleteMe(sub), {
				answer: { statusCode: 202, message: "Account deletion initiated" },
				jobs: [{ type: "AccountDelete", accountConfigId }],
			});
			const { state, deletedAt } =
				await client.accountConfig.get(accountConfigId);
			assert.equal(state, "deleting");
			assert.ok(deletedAt);
		}
	});

	it("deletes the sign-in in the request, after the removal is on its way", async () => {
		const sub = "delete-sign-in";
		const deleted: string[] = [];
		const queue = recordingQueue();

		await assert.rejects(
			deleteMe(sub, () => Promise.reject(new Error("no answer")), queue),
			/no answer/,
		);
		assert.equal(queue.sent.length, 1);

		const { answer } = await deleteMe(sub, async (person) => {
			deleted.push(person.sub, person.email);
		});
		assert.equal(answer.statusCode, 202);
		assert.deepEqual(deleted, [sub, `${sub}@example.com`]);
	});
});
