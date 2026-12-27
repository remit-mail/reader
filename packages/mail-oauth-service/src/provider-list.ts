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
	/** Also signs the state of a sign-in, and the reports of a calendar. */
	clientSecret: string;
	/** Where the provider sends the browser back. Its reports go beside it. */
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

/** Whether the package of a provider can do this. */
export const hasService = (
	provider: AccountProvider,
	service: AccountServiceName,
): boolean =>
	(service === AccountService.Mail ? provider.mail : provider.calendar) !==
	undefined;

/** What a person can sign in for here. Nothing without a client. */
export const offeredServices = ({
	provider,
	client,
}: ListedProvider): AccountServiceName[] =>
	orderServices(client?.services ?? []).filter((service) =>
		hasService(provider, service),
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
 * Every provider a host knows, and the core asks nothing else about a provider.
 * Reading it may wait, because a host can keep the client in a store of secrets.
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

/** Whether this IMAP server is the provider's own. */
export const isMailServerOf = (
	{ mailServer }: AccountProvider,
	imapHost: string,
): boolean =>
	mailServer?.imapHosts.includes(imapHost.trim().toLowerCase()) ?? false;

/** What the provider of this IMAP server says about it, when one is listed. */
export const mailServerAt = async (
	providers: ProviderList,
	imapHost: string,
): Promise<AccountProvider["mailServer"]> =>
	(await providers()).find(({ provider }) => isMailServerOf(provider, imapHost))
		?.provider.mailServer;

/** Where the spam check may not put mail of an account on this IMAP server. */
export const foldersSpamCheckKeepsOutOf = async (
	providers: ProviderList,
	imapHost: string,
): Promise<readonly FolderRole[]> =>
	(await mailServerAt(providers, imapHost))?.spamCheckKeepsOutOf ?? [];
