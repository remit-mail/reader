import { AccountService } from "@remit/domain-enums";
import type {
	AccountProvider,
	AccountServiceName,
	FolderRole,
} from "./provider.js";
import { orderServices } from "./services.js";
import { RefreshTokenError } from "./types.js";

/** The client an operator registered at a provider. */
export interface SignInClient {
	clientId: string;
	/**
	 * Also signs the state of a sign-in that is under way, and what a provider
	 * sends along when it reports a change in a calendar.
	 */
	clientSecret: string;
	/**
	 * Where the provider sends the browser back. The address for its reports of
	 * changes in a calendar comes from this one.
	 */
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

export const providerByKey = async (
	providers: ProviderList,
	key: string,
): Promise<ListedProvider> => {
	const listed = (await providers()).find(
		({ provider }) => provider.key === key,
	);
	if (!listed) throw new Error(`This host lists no provider "${key}"`);
	return listed;
};

/** Where the spam check may not put mail of an account on this IMAP server. */
export const foldersSpamCheckKeepsOutOf = async (
	providers: ProviderList,
	imapHost: string,
): Promise<readonly FolderRole[]> => {
	const host = imapHost.trim().toLowerCase();
	const server = (await providers())
		.map(({ provider }) => provider.mailServer)
		.find((known) => known?.imapHosts.includes(host));
	return server?.spamCheckKeepsOutOf ?? [];
};
