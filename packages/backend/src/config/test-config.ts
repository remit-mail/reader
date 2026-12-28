import { madeUpProvider } from "@remit/mail-oauth-service/test-helpers/made-up-provider";
import type { ApiConfig } from "./api-config.js";

export const testApiConfig = (
	overrides: Partial<ApiConfig> = {},
): ApiConfig => ({
	auth: { mode: "GatewayAuthorizer" },
	corsAllowedOrigins: [],
	publicOrigin: "https://reader.test",
	contentDeliveryDomain: "https://content.test",
	providers: async () => [{ provider: madeUpProvider() }],
	selfUpdate: "Disabled",
	updateControlDir: "/data/control",
	commit: "dev",
	responseValidation: "Skip",
	textMemoryBytes: 256 * 1024 * 1024,
	...overrides,
});
