import { AccountService } from "@remit/domain-enums";
import type { AccountProvider, AccountServiceName } from "./provider.js";
import { orderServices } from "./services.js";
import { RefreshTokenError } from "./types.js";

/** The client an operator registered at a provider. */
export interface SignInClient {
	clientId: string;
	/** Also signs the state of a sign-in that is under way. */
	clientSecret: string;
	/** Where the provider sends the browser back. */
	redirectUri: string;
	/** What the operator offers through this client. */
	services: readonly AccountServiceName[];
}

export interface ListedProvider {
	provider: AccountProvider;
	/**
	 * Absent when the operator brought none. Nobody can sign in then, and what
	 * the provider says about its mail servers and permissions still holds.
	 */
	client?: SignInClient;
}

/**
 * What a person can sign in for here. Nothing without a client, and no mail at a
 * provider without mail servers.
 */
export const offeredServices = ({
	provider,
	client,
}: ListedProvider): AccountServiceName[] =>
	orderServices(client?.services ?? []).filter(
		(service) => service !== AccountService.Mail || provider.mail,
	);

/** For a call to the provider that can't do without the client. */
export const requireClient = (
	client: SignInClient | undefined,
): SignInClient => {
	if (client) return client;
	throw new RefreshTokenError({
		kind: "config",
		code: "client_not_configured",
	});
};

/**
 * Every provider a host knows. The host fills it in one file, and the core asks
 * nothing else about a provider. Reading it may wait, because a host can keep
 * the client in a database.
 */
export type ProviderList = () => Promise<readonly ListedProvider[]>;

export const listedProvider = (
	listed: readonly ListedProvider[],
	key: string,
): ListedProvider => {
	const entry = listed.find(({ provider }) => provider.key === key);
	if (!entry) throw new Error(`This host lists no provider "${key}"`);
	return entry;
};

export const providerByKey = async (
	providers: ProviderList,
	key: string,
): Promise<ListedProvider> => listedProvider(await providers(), key);
