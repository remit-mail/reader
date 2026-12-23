import {
	mcp_device_code,
	mcp_oauth_client,
	mcp_oauth_consent,
} from "@remit/drizzle-service/schema-sets/mcp";
import { and, eq, exists, gt, isNull, notExists, or, sql } from "drizzle-orm";
import type { McpDatabase } from "./mcp-database.js";

export interface DeviceDecision {
	codeId: string;
	userId: string;
}

export interface DeviceApproval extends DeviceDecision {
	clientId: string;
	consentId: string;
	scopes: string[];
	resources: string[];
}

const openTo = ({ codeId, userId }: DeviceDecision) =>
	and(
		eq(mcp_device_code.id, codeId),
		eq(mcp_device_code.userId, userId),
		eq(mcp_device_code.status, "pending"),
		gt(mcp_device_code.expiresAt, new Date()),
	);

/**
 * Commits the device's owner, the consent and the approval together, or none
 * of them: a code can be redeemed as soon as it reads `approved`. Returns
 * whether it was approved.
 */
export const approveDevice = async (
	{ db, batch }: McpDatabase,
	approval: DeviceApproval,
): Promise<boolean> => {
	const { userId, clientId } = approval;
	const now = Date.now();
	const open = openTo(approval);
	const owned = exists(
		db
			.select({ id: mcp_oauth_client.id })
			.from(mcp_oauth_client)
			.where(
				and(
					eq(mcp_oauth_client.clientId, clientId),
					eq(mcp_oauth_client.userId, userId),
				),
			),
	);
	const [, , approved] = await batch([
		db
			.update(mcp_oauth_client)
			.set({ userId })
			.where(
				and(
					eq(mcp_oauth_client.clientId, clientId),
					or(
						isNull(mcp_oauth_client.userId),
						eq(mcp_oauth_client.userId, userId),
					),
					exists(
						db
							.select({ id: mcp_device_code.id })
							.from(mcp_device_code)
							.where(open),
					),
				),
			),
		db.insert(mcp_oauth_consent).select(
			db
				.select({
					id: sql<string>`${approval.consentId}`.as("id"),
					clientId: sql<string>`${clientId}`.as("client_id"),
					userId: sql<string>`${userId}`.as("user_id"),
					resources: sql`${JSON.stringify(approval.resources)}`.as("resources"),
					scopes: sql`${JSON.stringify(approval.scopes)}`.as("scopes"),
					createdAt: sql<Date>`${now}`.as("created_at"),
					updatedAt: sql<Date>`${now}`.as("updated_at"),
				})
				.from(mcp_device_code)
				.where(
					and(
						open,
						owned,
						notExists(
							db
								.select({ id: mcp_oauth_consent.id })
								.from(mcp_oauth_consent)
								.where(
									and(
										eq(mcp_oauth_consent.clientId, clientId),
										eq(mcp_oauth_consent.userId, userId),
									),
								),
						),
					),
				),
		),
		db
			.update(mcp_device_code)
			.set({ status: "approved" })
			.where(and(open, owned))
			.returning({ id: mcp_device_code.id }),
	] as const);
	return approved.length === 1;
};

export const denyDevice = async (
	{ db }: McpDatabase,
	decision: DeviceDecision,
): Promise<boolean> => {
	const denied = await db
		.update(mcp_device_code)
		.set({ status: "denied" })
		.where(openTo(decision))
		.returning({ id: mcp_device_code.id });
	return denied.length === 1;
};
