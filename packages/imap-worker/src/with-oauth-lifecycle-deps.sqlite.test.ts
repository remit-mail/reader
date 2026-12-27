import { messageObjectsInMemory } from "@remit/drizzle-service";
/**
 * What the account row holds after the lifecycle has written to it.
 *
 * The deps builder is the half that talks to the store, so it is tested against
 * the real repository over the shipped SQLite schema rather than a stand-in
 * that would only agree with itself: whether a stored reason survives, and
 * whether one that no longer applies is gone, is decided by the repository's
 * update semantics, where an absent field means "leave it alone".
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AccountItem } from "@remit/data-ports";
import { AccountOvertakenError } from "@remit/data-ports/errors";
import { AccountAuthType, ConnectionState } from "@remit/domain-enums";
import {
	type AccountRepo,
	createSqliteRepositories,
	NODE_SQLITE_LIMITS,
} from "@remit/drizzle-service";
import {
	createShippedSqliteDb,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import { noopLogger } from "@remit/logger";
import { RefreshTokenError } from "@remit/mail-oauth-service";
import { encryptRefreshToken } from "@remit/mailbox-service/account-credentials";
import { MailConnectionError } from "@remit/mailbox-service/types";
import type { SecretsService } from "@remit/secrets-service";
import type { TokenService } from "./context.js";
import {
	type OAuthLifecycleDeps,
	withOAuthLifecycle,
} from "./with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "./with-oauth-lifecycle-deps.js";

const secrets: SecretsService = {
	encrypt: async (plaintext) => ({
		encryptedDek: Buffer.from("dek"),
		encryptedData: Buffer.from(plaintext),
		iv: Buffer.from("iv"),
		authTag: Buffer.from("tag"),
	}),
	decrypt: async (payload) => payload.encryptedData.toString(),
};

const stored = (refreshToken: string): Promise<string> =>
	encryptRefreshToken(refreshToken, secrets);

/** The real deps, over a provider that answers a refresh this way. */
const deps = (
	getAccessToken: TokenService["getAccessToken"] = async () => ({
		accessToken: "access-token",
		expiresAt: 0,
		grantedScopes: [],
	}),
): OAuthLifecycleDeps => buildLifecycleDeps(secrets, repo, { getAccessToken });

const revoked = async (): Promise<never> => {
	throw new RefreshTokenError({
		kind: "reauth-required",
		code: "invalid_grant",
	});
};

const STALE_SYNC_ERROR = "Mailbox does not exist: [NONEXISTENT]";
const REFUSAL =
	"IMAP authentication failed: LOGIN failed. User is authenticated but not connected.";

let repo: AccountRepo;
let close: () => void;

const account = async (
	form: Partial<Pick<AccountItem, "authType" | "provider">> = {},
): Promise<AccountItem> =>
	repo.create({
		accountConfigId: "cfg-1",
		username: "matthijs@example.com",
		email: "matthijs@example.com",
		authType: AccountAuthType.Oauth,
		provider: "microsoft",
		oauthRefreshTokenHash: await stored("first"),
		imapHost: "outlook.office365.com",
		imapPort: 993,
		imapTls: true,
		imapStartTls: false,
		isActive: true,
		connectionState: ConnectionState.Authenticated,
		...form,
	});

before(async () => {
	const db = createShippedSqliteDb();
	close = db.close;
	const repos = createSqliteRepositories(
		sharedDatabases(db),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
	await repos.accountConfig.create({
		accountConfigId: "cfg-1",
		userId: "cfg-1",
	});
	repo = repos.account;
});

after(() => {
	close();
});

describe("the reason an account card reads back", () => {
	for (const [name, form] of [
		["an account in Microsoft's old form", {}],
		[
			"an account of any provider",
			{ authType: AccountAuthType.Oauth, provider: "example" },
		],
	] as const) {
		it(`keeps the refusal the mail server gave ${name}`, async () => {
			const created = await account(form);

			await withOAuthLifecycle(deps(), created, noopLogger, async () => {
				throw new MailConnectionError("auth", REFUSAL);
			});

			const row = await repo.get(created.accountId);
			assert.equal(row.connectionState, ConnectionState.ReauthRequired);
			assert.equal(row.lastError, REFUSAL);
		});
	}

	it("drops a reason the account has moved on from", async () => {
		const created = await account();
		// What a failed sync leaves behind (sync-mailboxes.ts): a folder that went
		// away, nothing to do with signing in.
		await repo.update(created.accountId, { lastError: STALE_SYNC_ERROR });

		// Hours later the refresh token is revoked. Re-authenticating is now the
		// whole story, and the mailbox that went missing is not it.
		await withOAuthLifecycle(
			deps(revoked),
			await repo.get(created.accountId),
			noopLogger,
			async () => assert.fail("there is no token to work with"),
		);

		const ended = await repo.get(created.accountId);
		assert.equal(ended.connectionState, ConnectionState.ReauthRequired);
		assert.equal(ended.oauthRefreshTokenHash, undefined);
		assert.equal(
			ended.lastError,
			undefined,
			"a stale sync error beside a Reconnect button reads as the reason for it",
		);
	});

	it("stores a chatty refusal at a length a card can hold", async () => {
		const created = await account();

		await withOAuthLifecycle(deps(), created, noopLogger, async () => {
			throw new MailConnectionError("auth", "x".repeat(4000));
		});

		const row = await repo.get(created.accountId);
		assert.equal(row.lastError?.length, 500);
	});
});

describe("a job from before a new sign-in", () => {
	const refusal = new MailConnectionError("auth", REFUSAL);
	const refusedByServer = async () => {
		throw refusal;
	};
	const signInAgain = async ({ accountId }: AccountItem) =>
		repo.updateAsRead(await repo.get(accountId), {
			oauthRefreshTokenHash: await stored("second"),
			connectionState: ConnectionState.NotAuthenticated,
		});

	it("leaves the new one alone when the old one has ended", async () => {
		const old = await account();
		let renewed: AccountItem | undefined;

		await assert.rejects(
			withOAuthLifecycle(
				deps(async () => {
					renewed = await signInAgain(old);
					return revoked();
				}),
				old,
				noopLogger,
				async () => {},
			),
			AccountOvertakenError,
		);

		assert.deepEqual(await repo.get(old.accountId), renewed);
	});

	it("leaves the new one alone when the mail server refused the old one", async () => {
		const old = await account();
		let renewed: AccountItem | undefined;

		await assert.rejects(
			withOAuthLifecycle(deps(), old, noopLogger, async () => {
				renewed = await signInAgain(old);
				return refusedByServer();
			}),
			AccountOvertakenError,
		);

		assert.deepEqual(await repo.get(old.accountId), renewed);
	});

	it("leaves the first one alone when it found none", async () => {
		const old = await account();
		await repo.update(old.accountId, {}, ["oauthRefreshTokenHash"]);
		const read = await repo.get(old.accountId);
		const signedIn = await signInAgain(old);

		await assert.rejects(
			withOAuthLifecycle(deps(), read, noopLogger, async () => {}),
			AccountOvertakenError,
		);

		assert.deepEqual(await repo.get(old.accountId), signedIn);
	});

	it("doesn't store its renewed token over the new one, and does its work", async () => {
		const old = await account();
		let renewed: AccountItem | undefined;
		let worked = false;

		await withOAuthLifecycle(
			deps(async () => {
				renewed = await signInAgain(old);
				return {
					accessToken: "access-token",
					expiresAt: 0,
					grantedScopes: [],
					refreshToken: "renewed",
				};
			}),
			old,
			noopLogger,
			async () => {
				worked = true;
			},
		);

		assert.equal(worked, true);
		assert.deepEqual(await repo.get(old.accountId), renewed);
	});

	it("asks for a new sign-in when the server refuses the token it renewed itself", async () => {
		const { accountId, oauthRefreshTokenHash } = await account();

		await withOAuthLifecycle(
			deps(async () => ({
				accessToken: "access-token",
				expiresAt: 0,
				grantedScopes: [],
				refreshToken: "renewed",
			})),
			await repo.get(accountId),
			noopLogger,
			refusedByServer,
		);

		const refused = await repo.get(accountId);
		assert.equal(refused.connectionState, ConnectionState.ReauthRequired);
		assert.equal(refused.lastError, REFUSAL);
		assert.notEqual(refused.oauthRefreshTokenHash, oauthRefreshTokenHash);
		assert.equal(refused.oauthRefreshTokenHash, await stored("renewed"));
	});
});

describe("which failures stop the work, and what the account row says after", () => {
	const passwordAccount = (passwordHash?: string): Promise<AccountItem> =>
		repo.create({
			accountConfigId: "cfg-1",
			username: "person@example.com",
			email: "person@example.com",
			authType: AccountAuthType.Password,
			passwordHash,
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: ConnectionState.Authenticated,
		});

	it("runs nothing for an account that has to sign in again", async () => {
		const created = await account();
		await repo.update(created.accountId, {
			connectionState: ConnectionState.ReauthRequired,
		});
		let worked = false;

		await withOAuthLifecycle(
			deps(),
			await repo.get(created.accountId),
			noopLogger,
			async () => {
				worked = true;
			},
		);

		assert.equal(worked, false);
	});

	// Issue #1120: a password account with nothing stored can only fail, and a
	// failing batch item fences the account's FIFO group.
	it("acks a password account that stores no password and says the credential is missing", async () => {
		const created = await passwordAccount();
		let worked = false;

		await withOAuthLifecycle(deps(), created, noopLogger, async () => {
			worked = true;
		});

		assert.equal(worked, false);
		assert.equal(
			(await repo.get(created.accountId)).connectionState,
			ConnectionState.CredentialsMissing,
		);
	});

	it("acks an OAuth account that holds no refresh token and asks for a sign-in", async () => {
		const created = await repo.create({
			accountConfigId: "cfg-1",
			username: "matthijs@example.com",
			email: "matthijs@example.com",
			authType: AccountAuthType.Oauth,
			provider: "microsoft",
			imapHost: "outlook.office365.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: ConnectionState.Authenticated,
		});

		await withOAuthLifecycle(deps(), created, noopLogger, async () => {});

		assert.equal(
			(await repo.get(created.accountId)).connectionState,
			ConnectionState.ReauthRequired,
		);
	});

	// A password that stopped working is the user's to fix in settings; the
	// state flip is reserved for OAuth, where a sign-in is the fix.
	for (const [name, error] of [
		["a refused password", new MailConnectionError("auth", "auth failed")],
		["a network failure", new MailConnectionError("network", "timeout")],
		["any other error", new Error("boom")],
	] as const) {
		it(`redelivers ${name} on a password account and leaves its state alone`, async () => {
			const created = await passwordAccount(await stored("app-password"));

			await assert.rejects(
				withOAuthLifecycle(deps(), created, noopLogger, async () => {
					throw error;
				}),
				error,
			);

			assert.equal(
				(await repo.get(created.accountId)).connectionState,
				ConnectionState.Authenticated,
			);
		});
	}

	it("redelivers a transient token failure and leaves the state alone", async () => {
		const created = await account();

		await assert.rejects(
			withOAuthLifecycle(
				deps(async () => {
					throw new RefreshTokenError({ kind: "transient", code: "503" });
				}),
				created,
				noopLogger,
				async () => {},
			),
			/transient/,
		);

		assert.equal(
			(await repo.get(created.accountId)).connectionState,
			ConnectionState.Authenticated,
		);
	});
});
