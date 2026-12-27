import { describeScopes } from "@remit/auth-service/scopes";
import {
	McpConsentPage,
	McpDevicePage,
	type McpDeviceState,
	McpLoginPage,
	type McpPageError,
} from "@remit/ui/mcp-pages";
import { renderPage } from "./render.js";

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
	appUrl: string,
): Response =>
	renderPage(
		`Allow ${clientName}`,
		<McpConsentPage
			clientName={clientName}
			permissions={describeScopes(scopes)}
			oauthQuery={oauthQuery}
			offerOperatorGrant={offerOperatorGrant}
			appUrl={appUrl}
		/>,
	);

export const deviceView = (
	state: McpDeviceState,
	appUrl: string,
	status = 200,
): Response =>
	renderPage(
		"Connect a device",
		<McpDevicePage state={state} appUrl={appUrl} />,
		status,
	);
