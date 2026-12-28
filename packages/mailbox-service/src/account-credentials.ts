/**
 * account-credentials.ts
 *
 * Single place in the codebase that picks the credential of an account.
 * All sync handlers (IMAP, SMTP) must call resolveConnectionCredentials
 * rather than duplicating credential logic.
 */

import type { AccountItem, IAccountRepository } from "@remit/data-ports";
import { signInProviderOf } from "@remit/data-ports/account-sign-in";
import { AccountOvertakenError } from "@remit/data-ports/errors";
import { AccountService, ConnectionState } from "@remit/domain-enums";
import type {
	AccessTokenService,
	AccountServiceName,
} from "@remit/mail-oauth-service";
import { RefreshTokenError } from "@remit/mail-oauth-service";
import {
	deserializeEncryptedPayload,
	type SecretsService,
	serializeEncryptedPayload,
} from "@remit/secrets-service";
import type { MailCredentials } from "./types.js";

/** ConnectionState is a const object (not a TS enum); this is its value type. */
export type ConnectionStateValue =
	(typeof ConnectionState)[keyof typeof ConnectionState];

/**
 * The fields that say whether an account holds a credential at all. Narrower
 * than AccountItem so a caller holding only an account summary can ask.
 */
export type StoredCredentialFields = Partial<
	Pick<
		AccountItem,
		| "authType"
		| "provider"
		| "passwordHash"
		| "oauthRefreshTokenHash"
		| "oauthTokenUpdatedAt"
	>
>;

/**
 * No credential of the kind this account's authType needs is stored. An
 * imported account holds none by design until its owner types one, so this is
 * a normal state of the world rather than a fault: no retry can change it, and
 * it is distinct from a credential the mail server rejected.
 *
 * `terminalState` is the connectionState that describes the account while it
 * stays this way, decided here so nothing downstream branches on authType.
 */
export interface MissingCredential {
	readonly status: "missing";
	readonly terminalState: ConnectionStateValue;
	readonly reason: string;
}

export type CredentialResolution =
	| {
			readonly status: "resolved";
			readonly credentials: MailCredentials;
			/** The sign-in behind them, for `updateConnectionState`. */
			readonly refreshTokenHash?: string;
	  }
	| MissingCredential;

/** The sign-in of an account, as it was read. */
export interface StoredSignIn {
	readonly provider: string;
	readonly refreshTokenHash: string;
	readonly signedInAt: number | undefined;
}

type StoredCredential =
	| { readonly status: "password"; readonly passwordHash: string }
	| ({ readonly status: "signIn" } & StoredSignIn)
	| MissingCredential;

const readStoredCredential = (
	account: StoredCredentialFields,
): StoredCredential => {
	const provider = signInProviderOf(account);

	if (provider) {
		if (!account.oauthRefreshTokenHash) {
			return {
				status: "missing",
				terminalState: ConnectionState.ReauthRequired,
				reason: `authType=${account.authType} but no oauthRefreshTokenHash`,
			};
		}
		return {
			status: "signIn",
			provider,
			refreshTokenHash: account.oauthRefreshTokenHash,
			signedInAt: account.oauthTokenUpdatedAt,
		};
	}

	if (!account.passwordHash) {
		return {
			status: "missing",
			terminalState: ConnectionState.CredentialsMissing,
			reason: "authType=password but no passwordHash",
		};
	}
	return { status: "password", passwordHash: account.passwordHash };
};

/**
 * Whether the account holds the credential its authType requires.
 *
 * Keyed on the stored credential, never on `connectionState`: a sync that was
 * running when the credential went away still writes that field.
 */
export const hasStoredCredential = (account: StoredCredentialFields): boolean =>
	readStoredCredential(account).status !== "missing";

/**
 * What to tell a person about the connection. Whether a credential is missing
 * comes from the stored one: a sync or a send that read the account earlier can
 * still write `credentials_missing` after the password was saved.
 */
export const shownConnection = (
	account: StoredCredentialFields &
		Pick<AccountItem, "connectionState" | "lastError">,
): Pick<AccountItem, "connectionState" | "lastError"> => {
	const stored = readStoredCredential(account);
	if (stored.status === "missing") {
		return { connectionState: stored.terminalState, lastError: undefined };
	}
	return {
		connectionState:
			account.connectionState === ConnectionState.CredentialsMissing
				? ConnectionState.NotAuthenticated
				: account.connectionState,
		lastError: account.lastError,
	};
};

/**
 * Whether the last that Remit heard of this mailbox is that the server took its
 * sign-in. One that is not reachable can be gone, and then Remit has the only copy.
 */
export const isMailboxReachable = (
	account: Parameters<typeof shownConnection>[0],
): boolean => {
	const { connectionState, lastError } = shownConnection(account);
	return connectionState === ConnectionState.Authenticated && !lastError;
};

/**
 * Why a send stopped at an account without a password. The message stays
 * `blocked` with this reason, and saving the password orders its send. Stored
 * messages carry this text, so another wording has to find the old one too.
 */
export const PASSWORD_NEEDED_TO_SEND =
	"This account needs its password before it can send. Open Settings → Accounts and enter it. This message then goes out by itself.";

export interface AccountCredentialsDeps {
	secrets: Pick<SecretsService, "decrypt" | "encrypt">;
	tokenService: AccessTokenService;
	accounts: Pick<IAccountRepository, "updateSignIn">;
}

/**
 * Stores what a job learned about the connection. Without words from the server
 * it takes away the ones that are stored, because they are about an older
 * failure. Throws `AccountOvertakenError` when the account has another sign-in by
 * now, or a first one: what the job learned doesn't hold for that.
 */
export const updateConnectionState = async (
	accounts: AccountCredentialsDeps["accounts"],
	accountId: string,
	refreshTokenHash: string | undefined,
	connectionState: ConnectionStateValue,
	lastError?: string,
): Promise<void> => {
	const updated = await accounts.updateSignIn(
		accountId,
		refreshTokenHash,
		{ connectionState, lastError },
		lastError === undefined ? ["lastError"] : undefined,
	);
	if (!updated) throw new AccountOvertakenError();
};

/**
 * Resolve IMAP credentials for an account.
 *
 * - Password accounts: decrypt passwordHash → return password credential.
 * - OAuth accounts: an access token, see `resolveAccessToken`.
 *
 * Returns `{ status: "missing" }` when the account stores no credential —
 * an expected outcome every caller settles terminally, never retries.
 *
 * Throws `RefreshTokenError` on OAuth failures; callers should handle:
 * - `kind === "reauth-required"` → the token is off the account; set
 *   connectionState to reauth_required, ACK
 * - `kind === "transient"` → rethrow (SQS retry)
 * - `kind === "config"` → rethrow (SQS retry / alert)
 */
export const resolveConnectionCredentials = async (
	account: AccountItem,
	deps: AccountCredentialsDeps,
): Promise<CredentialResolution> => {
	const stored = readStoredCredential(account);

	if (stored.status === "missing") {
		return stored;
	}

	if (stored.status === "signIn") {
		const { accessToken, refreshTokenHash } = await resolveAccessToken(
			account.accountId,
			AccountService.Mail,
			stored,
			deps,
		);
		return {
			status: "resolved",
			credentials: { kind: "accessToken", accessToken },
			refreshTokenHash,
		};
	}

	return {
		status: "resolved",
		credentials: await resolvePasswordCredentials(
			stored.passwordHash,
			deps.secrets,
		),
	};
};

const resolvePasswordCredentials = async (
	passwordHash: string,
	secrets: Pick<SecretsService, "decrypt">,
): Promise<MailCredentials> => {
	const password = await secrets.decrypt(
		deserializeEncryptedPayload(JSON.parse(passwordHash)),
	);
	return { kind: "password", password };
};

/**
 * An access token for one service of a sign-in, and the hash that the account
 * stores for that sign-in from then on.
 *
 * It stores a refresh token that the provider replaced before it answers. When
 * the provider says that the sign-in ended, it takes the token off the account,
 * and the `RefreshTokenError` goes on to the caller. Both only while the account
 * still has the token that was used. When a sign-in that ended has another in its
 * place, it throws `AccountOvertakenError` and the caller reads the account again.
 */
export const resolveAccessToken = async (
	accountId: string,
	service: AccountServiceName,
	{
		provider,
		refreshTokenHash,
		signedInAt,
		refused,
	}: StoredSignIn & { refused?: string },
	deps: AccountCredentialsDeps,
): Promise<{ accessToken: string; refreshTokenHash: string }> => {
	const refreshToken = await deps.secrets.decrypt(
		deserializeEncryptedPayload(JSON.parse(refreshTokenHash)),
	);

	const token = await deps.tokenService
		.getAccessToken({
			accountId,
			provider,
			service,
			refreshToken,
			signedInAt,
			refused,
		})
		.catch(async (error: unknown) => {
			if (!hasSignInEnded(error)) throw error;
			const ended = await deps.accounts.updateSignIn(
				accountId,
				refreshTokenHash,
				{},
				["oauthRefreshTokenHash", "oauthTokenUpdatedAt"],
			);
			throw ended ? error : new AccountOvertakenError();
		});
	const { accessToken } = token;
	if (!token.refreshToken) return { accessToken, refreshTokenHash };

	const renewedHash = await encryptRefreshToken(
		token.refreshToken,
		deps.secrets,
	);
	const renewed = await deps.accounts.updateSignIn(
		accountId,
		refreshTokenHash,
		{ oauthRefreshTokenHash: renewedHash },
	);
	return {
		accessToken,
		refreshTokenHash: renewed ? renewedHash : refreshTokenHash,
	};
};

/** Whether the person has to sign in again before there is another token. */
export const hasSignInEnded = (error: unknown): error is RefreshTokenError =>
	error instanceof RefreshTokenError && error.error.kind === "reauth-required";

/**
 * Build the encrypted hash string for an OAuth refresh token.
 * Helper used when first storing an OAuth token (e.g. after OAuth callback).
 */
export const encryptRefreshToken = async (
	refreshToken: string,
	secrets: Pick<SecretsService, "encrypt">,
): Promise<string> => {
	const payload = await secrets.encrypt(refreshToken);
	return JSON.stringify(serializeEncryptedPayload(payload));
};

export { ConnectionState, RefreshTokenError };
