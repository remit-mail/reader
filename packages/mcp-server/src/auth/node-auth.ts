import {
	type Auth,
	isUserDisabled,
	personOfSession,
	writeAudit,
} from "@remit/auth-service";
import { auth_account, auth_user } from "@remit/auth-service/schema";
import {
	createMcpAuth,
	type McpAuthConfig,
	type McpAuthServer,
	type McpSubjectOf,
} from "./authorization-server.js";
import { type McpAuthDb, refuseSharedTableWrites } from "./database.js";
import { mcpDatabase } from "./mcp-database.js";
import { checkRemitPassword } from "./remit-password.js";

export interface RemitApp {
	url: string;
	auth: Auth;
}

// Compared by address and not left to the cookie, which a browser also sends to
// another port of the same host.
const appSessionOn = (
	origin: string,
	app: RemitApp,
): McpSubjectOf | undefined => {
	if (new URL(app.url).origin !== origin) return undefined;
	return async (headers) => {
		const person = await personOfSession(app.auth, headers);
		return person ? { id: person.sub } : undefined;
	};
};

export const createSqliteMcpAuth = (
	config: McpAuthConfig,
	db: McpAuthDb,
	app: RemitApp,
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
				subjectOf: appSessionOn(config.origin, app),
			},
		},
	);
