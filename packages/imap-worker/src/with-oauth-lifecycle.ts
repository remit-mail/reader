/**
 * with-oauth-lifecycle.ts
 *
 * Centralizes the OAuth reauth/ACK contract shared by every IMAP handler.
 *
 * The contract (see issue #472):
 *  - If the account already requires reauth, skip all IMAP traffic entirely.
 *  - Credential resolution AND the per-handler work both run inside one
 *    try/catch so that a revoked OAuth token is caught regardless of where it
 *    surfaces (token mint vs. first IMAP command).
 *  - An account storing no credential at all is terminal, not transient: the
 *    account is flipped to the state that describes it and the event is ACKed.
 *    Retrying instead fenced the account's FIFO group for the message's whole
 *    visibility timeout, blocking the sync that follows the credential the
 *    user was still typing (issue #1120).
 *  - On a terminal auth failure (RefreshTokenError reauth-required, or
 *    MailConnectionError auth), flip the account to reauth_required and return
 *    WITHOUT rethrowing — this ACKs the SQS message so it is not retried.
 *    Only while the account has the sign-in that failed. After a new one the
 *    event is retried with that, and the new sign-in stays as it is.
 *    An IMAP refusal is stored with it, because not every refusal a mail server
 *    hands back is one re-authenticating clears: "SmtpClientAuthentication is
 *    disabled" needs a tenant setting changed, and an account card that only
 *    ever says "Re-authentication required" sends the user around a loop.
 *  - On transient / config / network errors, rethrow so SQS retries with
 *    backoff (let-it-crash).
 *
 * Tokens must NEVER appear in logs — only accountId / errorKind / errorCode.
 */

import type { AccountItem } from "@remit/data-ports";
import { signInProviderOf } from "@remit/data-ports/account-sign-in";
import { ConnectionState } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import {
	type AccountCredentialsDeps,
	type ConnectionStateValue,
	type CredentialResolution,
	hasSignInEnded,
	isClientRefused,
	resolveConnectionCredentials,
	updateConnectionState,
} from "@remit/mailbox-service/account-credentials";
import {
	MailConnectionError,
	type MailCredentials,
} from "@remit/mailbox-service/types";
import { isAccountReauthRequired } from "./account-check.js";

export type { ConnectionStateValue };

export interface OAuthLifecycleDeps extends AccountCredentialsDeps {
	/**
	 * Resolve credentials for the account. Defaults to
	 * resolveConnectionCredentials; overridable for testing. Kept as the ONLY
	 * authType branch in the codebase (see account-credentials.ts).
	 */
	resolveCredentials?: (
		account: AccountItem,
		deps: AccountCredentialsDeps,
	) => Promise<CredentialResolution>;
}

/**
 * Run `work` for an account under the shared OAuth reauth/ACK contract.
 *
 * `work` receives the resolved MailCredentials. Both credential resolution and
 * `work` run inside the same try/catch. Returns true after `work` succeeds
 * and false when the lifecycle ends the event early.
 */
export const withOAuthLifecycle = async (
	deps: OAuthLifecycleDeps,
	account: AccountItem,
	log: Logger,
	work: (credentials: MailCredentials) => Promise<void>,
): Promise<boolean> => {
	// Skip all IMAP traffic for accounts that already require reauth.
	if (isAccountReauthRequired(account, log)) {
		return false;
	}

	const { accountId } = account;
	const resolve = deps.resolveCredentials ?? resolveConnectionCredentials;
	let refreshTokenHash = account.oauthRefreshTokenHash;

	try {
		const resolution = await resolve(account, deps);
		if (resolution.status === "missing") {
			log.warn(
				{
					accountId: account.accountId,
					reason: resolution.reason,
					connectionState: resolution.terminalState,
				},
				"Account stores no credential; acking the event without IMAP traffic",
			);
			await updateConnectionState(
				deps.accounts,
				accountId,
				refreshTokenHash,
				resolution.terminalState,
			);
			return false; // ACK — no retry can produce a credential
		}
		refreshTokenHash = resolution.refreshTokenHash ?? refreshTokenHash;
		await work(resolution.credentials);
		return true;
	} catch (err) {
		// Terminal OAuth failure: token revoked / consent withdrawn.
		if (hasSignInEnded(err)) {
			log.warn(
				{
					accountId,
					errorKind: err.error.kind,
					errorCode: err.error.code,
				},
				"OAuth token revoked; marking account reauth_required",
			);
			await updateConnectionState(
				deps.accounts,
				accountId,
				undefined,
				ConnectionState.ReauthRequired,
			);
			return false; // ACK — do not retry
		}
		if (isClientRefused(err)) {
			log.error(
				{
					alert: "sign_in_client_refused",
					accountId,
					errorCode: err.error.code,
				},
				"The provider refuses this instance's sign-in client; the sign-in stays",
			);
		}

		// Terminal auth failure at the IMAP layer (bad credentials / expired token).
		// Only OAuth accounts can recover via the re-auth flow; password accounts
		// have no such path so we rethrow to preserve pre-PR batch-item-failure
		// behaviour instead of permanently fencing the account.
		if (err instanceof MailConnectionError && err.kind === "auth") {
			if (!signInProviderOf(account)) {
				throw err;
			}
			log.warn(
				{
					accountId: account.accountId,
					errorKind: err.kind,
					error: err.message,
				},
				"IMAP auth rejected; marking account reauth_required",
			);
			await updateConnectionState(
				deps.accounts,
				accountId,
				refreshTokenHash,
				ConnectionState.ReauthRequired,
				err.message,
			);
			return false; // ACK — do not retry
		}

		// Transient / network / config / unexpected: rethrow so SQS retries with
		// backoff.
		throw err;
	}
};
