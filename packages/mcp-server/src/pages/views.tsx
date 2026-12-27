import type { ConnectedApp } from "@remit/auth-service/connected-apps";
import { describeScopes } from "@remit/auth-service/scopes";
import {
	type McpConnectedApp,
	McpConnectedAppsPage,
	McpConsentPage,
	McpDevicePage,
	type McpDeviceState,
	McpLoginPage,
	type McpPageError,
} from "@remit/ui/mcp-pages";
import { renderPage } from "./render.js";

const connectedOn = new Intl.DateTimeFormat("en-GB", {
	dateStyle: "long",
	timeZone: "UTC",
});

export const loginView = (
	hiddenFields: Readonly<Record<string, string>>,
	status = 200,
	email?: string,
	error?: McpPageError,
): Response =>
	renderPage(
		"Sign in to remit",
		<McpLoginPage hiddenFields={hiddenFields} email={email} error={error} />,
		status,
	);

export const consentView = (
	oauthQuery: string,
	clientName: string,
	scopes: readonly string[],
	offerOperatorGrant: boolean,
): Response =>
	renderPage(
		`Allow ${clientName}`,
		<McpConsentPage
			clientName={clientName}
			permissions={describeScopes(scopes)}
			oauthQuery={oauthQuery}
			offerOperatorGrant={offerOperatorGrant}
		/>,
	);

export const deviceView = (state: McpDeviceState, status = 200): Response =>
	renderPage("Connect a device", <McpDevicePage state={state} />, status);

export const connectedAppsView = (
	connected: readonly ConnectedApp[],
	status = 200,
	disconnected?: string,
	error?: McpPageError,
): Response => {
	const apps: McpConnectedApp[] = connected.map((app) => ({
		clientId: app.clientId,
		name: app.name,
		permissions: app.permissions,
		connectedOn: connectedOn.format(app.connectedAt),
	}));
	return renderPage(
		"Connected apps",
		<McpConnectedAppsPage
			apps={apps}
			disconnected={disconnected}
			error={error}
		/>,
		status,
	);
};
