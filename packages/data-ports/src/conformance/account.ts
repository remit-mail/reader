import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
	AccountAuthType,
	AccountService,
	ConnectionState,
	SyncPhase,
} from "@remit/domain-enums";
import type { IAccountRepository } from "../interfaces/account.js";
import type { CreateAccountInput, UpdateAccountInput } from "../types.js";
import type { RepositoryConformanceHarness } from "./harness.js";

const accountInput = (accountConfigId: string): CreateAccountInput => ({
	accountConfigId,
	username: "person@example.com",
	email: "person@example.com",
	imapHost: "imap.example.com",
	imapPort: 993,
	imapTls: true,
	imapStartTls: false,
	isActive: true,
	connectionState: ConnectionState.NotAuthenticated,
});

const everyUpdatableField: Required<UpdateAccountInput> = {
	username: "renamed@example.org",
	email: "renamed@example.org",
	authType: AccountAuthType.Oauth,
	provider: "example",
	providerAccountId: "provider-account-1",
	syncedServices: [AccountService.Calendar],
	grantedScopes: ["https://outlook.office.com/SMTP.Send"],
	passwordHash: "password-ciphertext",
	oauthRefreshTokenHash: "refresh-token-ciphertext",
	oauthTokenUpdatedAt: 1_700_000_000_001,
	imapHost: "imap.example.org",
	imapPort: 143,
	imapTls: false,
	imapStartTls: true,
	smtpEnabled: true,
	smtpHost: "smtp.example.org",
	smtpPort: 465,
	smtpTls: true,
	smtpStartTls: true,
	smtpUsername: "smtp-person",
	smtpPasswordHash: "smtp-password-ciphertext",
	isActive: false,
	connectionState: ConnectionState.Authenticated,
	deletedAt: 1_700_000_000_002,
	lastConnectedAt: 1_700_000_000_003,
	lastSyncAt: 1_700_000_000_004,
	lastError: "refused",
	syncPhase: SyncPhase.complete,
	syncRequestedAt: 1_700_000_000_005,
	mailboxCountTotal: 7,
	mailboxCountSynced: 3,
};

export function accountRepositoryConformance(
	harness: RepositoryConformanceHarness<IAccountRepository>,
): void {
	describe("IAccountRepository conformance", () => {
		let repo: IAccountRepository;

		before(async () => {
			repo = await harness.createRepository();
		});

		after(() => harness.teardown());

		test("an account created without a service selection syncs mail", async () => {
			const created = await repo.create(accountInput(harness.makeId()));

			assert.deepEqual(created.syncedServices, [AccountService.Mail]);
			assert.deepEqual((await repo.get(created.accountId)).syncedServices, [
				AccountService.Mail,
			]);
		});

		test("an account keeps the selection it was created with", async () => {
			const created = await repo.create({
				...accountInput(harness.makeId()),
				syncedServices: [AccountService.Calendar],
			});

			assert.deepEqual((await repo.get(created.accountId)).syncedServices, [
				AccountService.Calendar,
			]);
		});

		test("an update replaces the selection outright", async () => {
			const created = await repo.create(accountInput(harness.makeId()));

			const updated = await repo.update(created.accountId, {
				syncedServices: [AccountService.Mail, AccountService.Calendar],
			});

			assert.deepEqual(updated.syncedServices, [
				AccountService.Mail,
				AccountService.Calendar,
			]);
			assert.deepEqual((await repo.get(created.accountId)).syncedServices, [
				AccountService.Mail,
				AccountService.Calendar,
			]);
		});

		test("an update that leaves the selection out keeps it", async () => {
			const created = await repo.create({
				...accountInput(harness.makeId()),
				syncedServices: [AccountService.Calendar],
			});

			await repo.update(created.accountId, { lastError: "timeout" });

			assert.deepEqual((await repo.get(created.accountId)).syncedServices, [
				AccountService.Calendar,
			]);
		});

		test("the mail sources of a config leave out an account with mail off", async () => {
			const accountConfigId = harness.makeId();
			const mailOnly = await repo.create(accountInput(accountConfigId));
			const both = await repo.create({
				...accountInput(accountConfigId),
				syncedServices: [AccountService.Mail, AccountService.Calendar],
			});
			await repo.create({
				...accountInput(accountConfigId),
				syncedServices: [AccountService.Calendar],
			});
			await repo.create(accountInput(harness.makeId()));

			const sources =
				await repo.listMailSourcesByAccountConfig(accountConfigId);

			assert.deepEqual(
				sources.map((account) => account.accountId).sort(),
				[mailOnly.accountId, both.accountId].sort(),
			);
		});

		test("an update stores every field it is handed", async () => {
			const created = await repo.create(accountInput(harness.makeId()));

			await repo.update(created.accountId, everyUpdatableField);

			const stored = await repo.get(created.accountId);
			assert.deepEqual(stored, {
				...created,
				...everyUpdatableField,
				updatedAt: stored.updatedAt,
			});
		});

		for (const field of [
			"username",
			"authType",
			"provider",
			"imapHost",
			"imapPort",
			"imapTls",
			"smtpHost",
			"smtpPort",
			"smtpTls",
			"smtpUsername",
			"passwordHash",
			"smtpPasswordHash",
			"deletedAt",
		] as const) {
			test(`an update of an account as it was read writes nothing after its ${field} changed`, async () => {
				const read = await repo.create(accountInput(harness.makeId()));
				const changed = await repo.update(read.accountId, {
					[field]: everyUpdatableField[field],
				});

				const late = await repo.updateUnchanged(read, { isActive: false }, [
					"passwordHash",
				]);

				assert.equal(late, null);
				assert.deepEqual(await repo.get(read.accountId), changed);
			});
		}

		test("an update of an account as it was read lands while a sync writes its state", async () => {
			const read = await repo.create({
				...accountInput(harness.makeId()),
				passwordHash: "password",
				smtpPasswordHash: "smtp-password",
			});
			await repo.update(read.accountId, {
				connectionState: ConnectionState.Authenticated,
				lastSyncAt: 1_700_000_000_004,
				lastError: "refused",
				syncPhase: SyncPhase.complete,
				oauthRefreshTokenHash: "renewed",
			});

			const updated = await repo.updateUnchanged(
				read,
				{ imapHost: "imap.example.org", passwordHash: "new" },
				["smtpPasswordHash", "lastError"],
			);

			assert.equal(updated?.imapHost, "imap.example.org");
			assert.equal(updated?.passwordHash, "new");
			assert.equal(updated?.smtpPasswordHash, undefined);
			assert.equal(updated?.lastError, undefined);
			assert.equal(updated?.lastSyncAt, 1_700_000_000_004);
			assert.deepEqual(await repo.get(read.accountId), updated);
		});

		test("an update of an account as it was read writes nothing once the account is gone", async () => {
			const read = await repo.create(accountInput(harness.makeId()));
			await repo.delete(read.accountId);

			assert.equal(await repo.updateUnchanged(read, { isActive: false }), null);
		});

		test("a removed account keeps no password and no sign-in", async () => {
			const { accountId } = await repo.create({
				...accountInput(harness.makeId()),
				...everyUpdatableField,
				isActive: true,
				deletedAt: undefined,
			});

			await repo.markRemoved(accountId, 1_700_000_000_006);

			const stored = await repo.get(accountId);
			assert.equal(stored.deletedAt, 1_700_000_000_006);
			assert.equal(stored.isActive, false);
			assert.equal(stored.passwordHash, undefined);
			assert.equal(stored.smtpPasswordHash, undefined);
			assert.equal(stored.oauthRefreshTokenHash, undefined);
			assert.equal(stored.oauthTokenUpdatedAt, undefined);
			assert.deepEqual(stored.grantedScopes, []);
		});

		test("marking an account that is already gone is no error", async () => {
			await repo.markRemoved(harness.makeId(), 1_700_000_000_006);
		});
	});
}
