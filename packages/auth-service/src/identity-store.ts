import { randomUUID } from "node:crypto";
import {
	mcp_device_code,
	mcp_oauth_access_token,
	mcp_oauth_client,
	mcp_oauth_consent,
	mcp_oauth_refresh_token,
	mcp_session,
} from "@remit/drizzle-service/schema-sets/mcp";
import type { Db } from "@remit/drizzle-service/sqlite";
import { logger } from "@remit/logger";
import { and, desc, eq, inArray, isNull, lt } from "drizzle-orm";
import type { AuditAction, AuditRecord } from "./constants.js";
import {
	auth_session,
	auth_user,
	auth_verification,
	identity_audit_event,
} from "./schema/auth-schema-sqlite.js";

export const HOST_CLIENT_IP = "host";

const AUDIT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export type IdentityDb = Db;

export interface IdentityStore {
	db: IdentityDb;
	immediate<T>(work: () => T): T;
	audit(record: AuditRecord): void;
	close(): void;
}

const logAudit = (record: AuditRecord): void => {
	// biome-ignore lint/plugin/no-logger-info: an identity audit record is an audit-grade signal
	logger.info({ audit: record }, "Identity audit event");
};

const insertAudit = (db: IdentityDb, record: AuditRecord): void => {
	const now = Date.now();
	db.delete(identity_audit_event)
		.where(
			lt(identity_audit_event.occurredAt, new Date(now - AUDIT_RETENTION_MS)),
		)
		.run();
	db.insert(identity_audit_event)
		.values({
			auditEventId: randomUUID(),
			occurredAt: new Date(now),
			...record,
		})
		.run();
};

export const writeAudit = (db: IdentityDb, record: AuditRecord): void => {
	insertAudit(db, record);
	logAudit(record);
};

export const openIdentityStore = async (
	filename: string,
): Promise<IdentityStore> => {
	const { openSqlite } = await import("@remit/drizzle-service/sqlite");
	const handle = openSqlite({
		filename,
		mode: "create",
	});
	const { db } = handle;
	let pending: AuditRecord[] | null = null;

	const audit = (record: AuditRecord): void => {
		insertAudit(db, record);
		if (pending) pending.push(record);
		else logAudit(record);
	};

	const immediate = <T>(work: () => T): T => {
		pending = [];
		const written = pending;
		const result = (() => {
			try {
				return handle.immediate(work);
			} finally {
				pending = null;
			}
		})();
		for (const record of written) logAudit(record);
		return result;
	};

	return { db, immediate, audit, close: handle.close };
};

export const isUserDisabled = (db: IdentityDb, userId: string): boolean =>
	db
		.select({ disabled: auth_user.disabled })
		.from(auth_user)
		.where(eq(auth_user.id, userId))
		.get()?.disabled === true;

export const sessionUserOf = (
	store: IdentityStore,
	sessionToken: string,
): { userId: string; disabled: boolean } | undefined =>
	store.db
		.select({ userId: auth_user.id, disabled: auth_user.disabled })
		.from(auth_session)
		.innerJoin(auth_user, eq(auth_user.id, auth_session.userId))
		.where(eq(auth_session.token, sessionToken))
		.get();

export const markSignedIn = (store: IdentityStore, userId: string): void => {
	store.db
		.update(auth_user)
		.set({ lastSignInAt: new Date() })
		.where(eq(auth_user.id, userId))
		.run();
};

export const deleteSessions = (store: IdentityStore, userId: string): void => {
	store.db.delete(auth_session).where(eq(auth_session.userId, userId)).run();
};

export const revokeUser = (store: IdentityStore, userId: string): void => {
	const { db } = store;
	const revoked = new Date();
	deleteSessions(store, userId);
	db.delete(mcp_oauth_consent)
		.where(eq(mcp_oauth_consent.userId, userId))
		.run();
	db.update(mcp_oauth_access_token)
		.set({ revoked })
		.where(
			and(
				eq(mcp_oauth_access_token.userId, userId),
				isNull(mcp_oauth_access_token.revoked),
			),
		)
		.run();
	db.update(mcp_oauth_refresh_token)
		.set({ revoked })
		.where(
			and(
				eq(mcp_oauth_refresh_token.userId, userId),
				isNull(mcp_oauth_refresh_token.revoked),
			),
		)
		.run();
	db.delete(mcp_session).where(eq(mcp_session.userId, userId)).run();
};

/**
 * Deletes what a person signs in with, and every app that was connected through
 * it. The sessions and the password go with the row of the person. Audit records
 * stay until their own end. A sign-in that is already gone is fine.
 */
export const deleteSignIn = (store: IdentityStore, userId: string): void =>
	store.immediate(() => {
		const { db } = store;
		for (const table of [
			mcp_session,
			mcp_oauth_client,
			mcp_oauth_refresh_token,
			mcp_oauth_access_token,
			mcp_oauth_consent,
			mcp_device_code,
		]) {
			db.delete(table).where(eq(table.userId, userId)).run();
		}
		db.delete(auth_verification)
			.where(eq(auth_verification.value, userId))
			.run();
		db.delete(auth_user).where(eq(auth_user.id, userId)).run();
	});

const revokeEveryone = (store: IdentityStore): void => {
	const { db } = store;
	const revoked = new Date();
	db.delete(auth_session).run();
	db.delete(mcp_oauth_consent).run();
	db.update(mcp_oauth_access_token)
		.set({ revoked })
		.where(isNull(mcp_oauth_access_token.revoked))
		.run();
	db.update(mcp_oauth_refresh_token)
		.set({ revoked })
		.where(isNull(mcp_oauth_refresh_token.revoked))
		.run();
	db.delete(mcp_session).run();
};

export const applySignInSwitch = (
	store: IdentityStore,
	signInEnabled: boolean,
): void => {
	store.immediate(() => {
		if (!signInEnabled) revokeEveryone(store);
		const latest = store.db
			.select({ action: identity_audit_event.action })
			.from(identity_audit_event)
			.where(
				inArray(identity_audit_event.action, ["KillSwitchOn", "KillSwitchOff"]),
			)
			.orderBy(desc(identity_audit_event.occurredAt))
			.limit(1)
			.get();
		const state: AuditAction = signInEnabled ? "KillSwitchOff" : "KillSwitchOn";
		const changed = latest ? latest.action !== state : !signInEnabled;
		if (!changed) return;
		store.audit({
			actor: "env",
			target: "all",
			action: state,
			outcome: "Succeeded",
			clientIp: HOST_CLIENT_IP,
		});
	});
};
