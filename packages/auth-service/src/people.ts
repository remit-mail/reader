import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Auth } from "./auth.js";
import {
	applySignInSwitch,
	deleteSignIn,
	HOST_CLIENT_IP,
	type IdentityStore,
	revokeUser,
} from "./identity-store.js";
import {
	auth_account,
	auth_user,
	auth_verification,
} from "./schema/auth-schema-sqlite.js";

export interface PeopleAdmin {
	/** False when no account has this email. */
	enableByEmail(email: string): boolean;
	/** The reset link, or undefined when no account has this email. */
	resetByEmail(email: string): Promise<string | undefined>;
	applySignInSwitch(signInEnabled: boolean): void;
	deleteSignIn(userId: string): void;
	close(): void;
}

export interface PeopleConfig {
	auth: Auth;
	store: IdentityStore;
	baseURL: string;
}

const RESET_TTL_MS = 24 * 60 * 60 * 1000;
const CREDENTIAL_PROVIDER = "credential";
const SHELL_ACTOR = "shell";

const newSecret = (): string => randomBytes(32).toString("base64url");

const digestOf = (value: string): string =>
	createHash("sha256").update(value).digest("base64url");

/**
 * The identifier better-auth looks a reset row up by under
 * `verification.storeIdentifier: { overrides: { "reset-password": "hashed" } }`:
 * the SHA-256 of `reset-password:<token>`, base64url without padding.
 */
export const resetIdentifierOf = (token: string): string =>
	digestOf(`reset-password:${token}`);

const userIdOf = (store: IdentityStore, email: string): string | undefined =>
	store.db
		.select({ userId: auth_user.id })
		.from(auth_user)
		.where(eq(sql`lower(${auth_user.email})`, email.trim().toLowerCase()))
		.get()?.userId;

const issueReset = (
	store: IdentityStore,
	userId: string,
	scrambledHash: string,
): string => {
	const { db } = store;
	const now = new Date();
	const token = newSecret();
	db.delete(auth_verification).where(eq(auth_verification.value, userId)).run();
	db.insert(auth_verification)
		.values({
			id: randomUUID(),
			identifier: resetIdentifierOf(token),
			value: userId,
			expiresAt: new Date(now.getTime() + RESET_TTL_MS),
			createdAt: now,
			updatedAt: now,
		})
		.run();
	db.update(auth_account)
		.set({ password: scrambledHash, updatedAt: now })
		.where(
			and(
				eq(auth_account.userId, userId),
				eq(auth_account.providerId, CREDENTIAL_PROVIDER),
			),
		)
		.run();
	revokeUser(store, userId);
	return token;
};

export const createPeopleDirectory = async (
	config: PeopleConfig,
): Promise<PeopleAdmin> => {
	const { store } = config;
	const { password: passwords } = await config.auth.$context;

	return {
		enableByEmail: (email) =>
			store.immediate(() => {
				const userId = userIdOf(store, email);
				if (!userId) return false;
				store.db
					.update(auth_user)
					.set({ disabled: false })
					.where(eq(auth_user.id, userId))
					.run();
				store.audit({
					actor: SHELL_ACTOR,
					target: userId,
					action: "UserEnabled",
					outcome: "Succeeded",
					clientIp: HOST_CLIENT_IP,
				});
				return true;
			}),

		resetByEmail: async (email) => {
			const scrambledHash = await passwords.hash(newSecret());
			return store.immediate(() => {
				const userId = userIdOf(store, email);
				if (!userId) return undefined;
				const token = issueReset(store, userId, scrambledHash);
				store.audit({
					actor: SHELL_ACTOR,
					target: userId,
					action: "PasswordResetIssued",
					outcome: "Succeeded",
					clientIp: HOST_CLIENT_IP,
				});
				return `${config.baseURL}/reset-password/${token}`;
			});
		},

		applySignInSwitch: (signInEnabled) =>
			applySignInSwitch(store, signInEnabled),

		deleteSignIn: (userId) => deleteSignIn(store, userId),

		close: () => store.close(),
	};
};
