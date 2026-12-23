export * from "./mail-oauth-service.js";
export * from "./microsoft-errors.js";
export * from "./microsoft-scopes.js";
export type * from "./provider.js";
export * from "./types.js";

import { AccountService } from "@remit/domain-enums";
import { microsoftScopes } from "./microsoft-scopes.js";
import type { AccountServiceName } from "./provider.js";
import type { OAuthProviderConfig } from "./types.js";

const MICROSOFT_TOKEN_ENDPOINT =
	"https://login.microsoftonline.com/common/oauth2/v2.0/token";
const MICROSOFT_AUTHORIZATION_ENDPOINT =
	"https://login.microsoftonline.com/common/oauth2/v2.0/authorize";

export function microsoftProviderConfig(opts: {
	clientId: string;
	clientSecret: string;
	services?: readonly AccountServiceName[];
	overrides?: Partial<
		Pick<
			OAuthProviderConfig,
			"tokenEndpoint" | "authorizationEndpoint" | "scopes"
		>
	>;
}): OAuthProviderConfig {
	return {
		provider: "microsoft",
		clientId: opts.clientId,
		clientSecret: opts.clientSecret,
		tokenEndpoint: opts.overrides?.tokenEndpoint ?? MICROSOFT_TOKEN_ENDPOINT,
		authorizationEndpoint:
			opts.overrides?.authorizationEndpoint ?? MICROSOFT_AUTHORIZATION_ENDPOINT,
		scopes:
			opts.overrides?.scopes ??
			microsoftScopes(opts.services ?? [AccountService.Mail]),
	};
}
