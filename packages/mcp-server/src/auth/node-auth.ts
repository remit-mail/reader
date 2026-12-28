import { isUserDisabled, writeAudit } from "@remit/auth-service";
import { auth_account, auth_user } from "@remit/auth-service/schema";
import {
	createMcpAuth,
	type McpAuthConfig,
	type McpAuthServer,
} from "./authorization-server.js";
import { type McpAuthDb, refuseSharedTableWrites } from "./database.js";
import { mcpDatabase } from "./mcp-database.js";
import { checkRemitPassword } from "./remit-password.js";

export const createSqliteMcpAuth = (
	config: McpAuthConfig,
	db: McpAuthDb,
): McpAuthServer =>
	createMcpAuth(
		config,
		mcpDatabase(refuseSharedTableWrites(db), {
			user: auth_user,
			account: auth_account,
		}),
		{
			isDisabled: async (userId) => isUserDisabled(db, userId),
			isOperator: async () => false,
			audit: async (record) => writeAudit(db, record),
			browser: {
				signIn: (email, password) => checkRemitPassword(db, email, password),
			},
		},
	);
