export { CLIENT_IP_HEADER } from "@remit/auth-service/constants";
export {
	describeScopes,
	MCP_ACCOUNT_SCOPE,
	MCP_ACTIONS_SCOPE,
	MCP_CALENDAR_SCOPE,
	MCP_OPERATOR_SCOPE,
	MCP_READ_SCOPE,
	MCP_RULES_SCOPE,
	MCP_SCOPES,
	MCP_SEND_SCOPE,
	OFFLINE_ACCESS_SCOPE,
} from "@remit/auth-service/scopes";
export {
	type ApiDoorConfig,
	createApiDoor,
	isApiDoorPath,
	type ServeApiRequest,
} from "./api-door.js";
export {
	challenge,
	createMcpApp,
	createMcpPages,
	type McpAppConfig,
	type McpChallengeError,
	type McpPagesConfig,
	type McpResourceConfig,
	protectedResourceMetadata,
} from "./app.js";
export {
	API_PATH,
	AUTH_BASE_PATH,
	apiResource,
	CONSENT_PATH,
	createBetterAuthTokenVerifier,
	createMcpAuth,
	DEVICE_APPROVE_PATH,
	DEVICE_CODE_PATH,
	DEVICE_DENY_PATH,
	DEVICE_PATH,
	JWKS_PATH,
	LOGIN_PATH,
	MCP_PATH,
	type McpAuth,
	type McpAuthConfig,
	type McpAuthRoutes,
	type McpAuthServer,
	type McpBrowserAuth,
	type McpBrowserRoutes,
	type McpFormAuth,
	type McpIdentity,
	type McpSessionState,
	type McpSignInResult,
	type McpSubject,
	type McpSubjectOf,
	mcpResource,
	OAUTH2_PATH_PREFIX,
	SIGN_IN_PATH,
	type SignIn,
} from "./auth/authorization-server.js";
export {
	type McpDatabase,
	type McpSqliteDatabase,
	type McpUserTables,
	mcpDatabase,
} from "./auth/mcp-database.js";
export type {
	TokenVerification,
	TokenVerifier,
} from "./auth/token-verifier.js";
export {
	claudeMcpAddCommand,
	type DeviceLoginIo,
	type DeviceLoginResult,
	deviceLogin,
} from "./cli/device-login.js";
export {
	FOLDER_POLL_INTERVAL_MS,
	FOLDER_SETTLE_TIMEOUT_MS,
	type FolderToolDeps,
	type McpDeps,
	type McpDepsExtras,
	MOVE_BATCH_BUDGET_MS,
	type MoveToolDeps,
	mcpDepsOf,
} from "./deps.js";
export { STYLESHEET_PATH } from "./pages/assets.js";
export { errorPage, pageError, renderPage } from "./pages/render.js";
export {
	consentView,
	deviceView,
	loginView,
} from "./pages/views.js";
export {
	createMcpHandler,
	type McpPrincipal,
	type McpRequestHandler,
} from "./server.js";
