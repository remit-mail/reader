import type { ProviderPlugin } from "@remit/mail-oauth-service";
import { googlePlugin } from "@remit/provider-google";
import { microsoftPlugin } from "@remit/provider-microsoft";

/** The providers of this host, in the order that the app shows them. */
export const providerPlugins: readonly ProviderPlugin[] = [
	microsoftPlugin,
	googlePlugin,
];
