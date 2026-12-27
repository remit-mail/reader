import type { ConnectedApp } from "@remit/api-openapi-types";
import {
	mcp_oauth_access_token,
	mcp_oauth_client,
	mcp_oauth_consent,
	mcp_oauth_refresh_token,
} from "@remit/drizzle-service/schema-sets/mcp";
import { and, asc, eq, sql } from "drizzle-orm";
import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core";
import { describeScopes } from "./scopes.js";

export type { ConnectedApp };

/** The apps connected to one person's mail, kept by the MCP connector. */
export interface ConnectedApps {
	/** The one that was connected first comes first. */
	list(userId: string): Promise<ConnectedApp[]>;
	/** The app's next call is refused. An app that is already gone is fine. */
	disconnect(userId: string, clientId: string): Promise<void>;
}

/** A database with the connector's tables, in this process or elsewhere. */
export type ConnectedAppsDatabase = Pick<
	SQLiteAsyncDatabase<"sync" | "async", unknown>,
	"select" | "update" | "delete"
>;

// better-auth writes a list as text into the JSON column, and the approval of a
// device writes the list itself.
const scopesOf = (stored: unknown): string[] =>
	typeof stored === "string" ? JSON.parse(stored) : (stored as string[]);

export const createConnectedApps = (
	db: ConnectedAppsDatabase,
): ConnectedApps => ({
	list: async (userId) => {
		const consents = await db
			.select({
				clientId: mcp_oauth_consent.clientId,
				name: mcp_oauth_client.name,
				scopes: mcp_oauth_consent.scopes,
				connectedAt: sql<number>`${mcp_oauth_consent.createdAt}`,
			})
			.from(mcp_oauth_consent)
			.innerJoin(
				mcp_oauth_client,
				eq(mcp_oauth_client.clientId, mcp_oauth_consent.clientId),
			)
			.where(eq(mcp_oauth_consent.userId, userId))
			.orderBy(asc(mcp_oauth_consent.createdAt));
		const apps = new Map<
			string,
			Omit<ConnectedApp, "permissions"> & { scopes: Set<string> }
		>();
		for (const { clientId, name, scopes, connectedAt } of consents) {
			const app = apps.get(clientId) ?? {
				clientId,
				name: name ?? clientId,
				connectedAt,
				scopes: new Set(),
			};
			for (const scope of scopesOf(scopes)) app.scopes.add(scope);
			apps.set(clientId, app);
		}
		return [...apps.values()].map(({ scopes, ...app }) => ({
			...app,
			permissions: describeScopes([...scopes]),
		}));
	},

	// The consent goes last: when a write fails, the app is still in the list, so
	// the person can disconnect it again.
	disconnect: async (userId, clientId) => {
		const revoked = new Date();
		for (const tokens of [mcp_oauth_refresh_token, mcp_oauth_access_token]) {
			await db
				.update(tokens)
				.set({ revoked })
				.where(and(eq(tokens.userId, userId), eq(tokens.clientId, clientId)));
		}
		await db
			.delete(mcp_oauth_consent)
			.where(
				and(
					eq(mcp_oauth_consent.userId, userId),
					eq(mcp_oauth_consent.clientId, clientId),
				),
			);
	},
});
