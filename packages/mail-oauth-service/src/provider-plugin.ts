import { AccountService } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import type { AccountProvider, AccountServiceName } from "./provider.js";
import type {
	ListedProvider,
	ProviderList,
	SignInClient,
} from "./provider-list.js";

/** The one thing a provider package exports for the list of a host. */
export interface ProviderPlugin {
	/** `AccountProvider.key`, for example `google`. */
	key: string;
	/** How the settings of its client start, for example `GOOGLE_OAUTH`. */
	settings: string;
	/**
	 * Throws when the client can't be one of this provider. Whatever it throws
	 * goes to the log, so it never holds a value of the client.
	 */
	connect(
		client: SignInClient | undefined,
		overrides?: object,
	): AccountProvider;
}

export const connectProvider = (
	plugin: ProviderPlugin,
	client?: SignInClient,
	overrides?: object,
): ListedProvider => ({ provider: plugin.connect(client, overrides), client });

/** Plain text, or a binding that has to be asked, as in a Secrets Store. */
type Setting = string | { get(): Promise<string> } | undefined;

const servicesIn = (name: string, list: string): AccountServiceName[] => {
	const known = Object.values(AccountService);
	return list.split(",").map((entry) => {
		const service = known.find((one) => one === entry.trim());
		// Without the value: somebody can paste the secret on this line.
		if (!service) throw new Error(`${name} takes only ${known.join(" and ")}`);
		return service;
	});
};

const overridesIn = (name: string, json: string): object => {
	try {
		return JSON.parse(json);
	} catch {
		// The error of the parser quotes the value.
		throw new Error(`${name} is not JSON`);
	}
};

/**
 * The providers of a host, from its settings. `_CLIENT_ID` and `_CLIENT_SECRET`
 * are the client. `_SERVICES` is what to offer, such as `Calendar,Mail`, and
 * without it that is all the package has. `_OVERRIDES` has other addresses as
 * JSON, for tests. `PUBLIC_ORIGIN` is where the provider sends people back to.
 *
 * They are read at every use of the list, so a client works from the moment that
 * it is there. One that can't be read takes away the sign-in of its own provider,
 * and leaves the others in the list.
 */
export const providersFromSettings = (
	plugins: readonly ProviderPlugin[],
	settings: object,
	logger: Pick<Logger, "error">,
): ProviderList => {
	const read = async (name: string): Promise<string | undefined> => {
		const setting = (settings as Record<string, Setting>)[name];
		const value = typeof setting === "object" ? await setting.get() : setting;
		return value?.trim() || undefined;
	};

	const clientOf = async ({
		key,
		settings: start,
	}: ProviderPlugin): Promise<SignInClient | undefined> => {
		const clientId = await read(`${start}_CLIENT_ID`);
		const clientSecret = await read(`${start}_CLIENT_SECRET`);
		if (!clientId || !clientSecret) return undefined;
		const services = await read(`${start}_SERVICES`);
		return {
			clientId,
			clientSecret,
			redirectUri: new URL(
				`/api/accounts/oauth/${key}/callback`,
				await read("PUBLIC_ORIGIN"),
			).href,
			services: services
				? servicesIn(`${start}_SERVICES`, services)
				: Object.values(AccountService),
		};
	};

	const connect = async (plugin: ProviderPlugin): Promise<ListedProvider> => {
		const client = await clientOf(plugin);
		const name = `${plugin.settings}_OVERRIDES`;
		const json = await read(name);
		const overrides = json ? overridesIn(name, json) : undefined;
		return connectProvider(plugin, client, overrides);
	};

	const connectWhatCanBeRead = (plugin: ProviderPlugin) =>
		connect(plugin).catch((error: unknown): ListedProvider => {
			logger.error(
				{ alert: "sign_in_client_unreadable", provider: plugin.key, error },
				"The client of a sign-in provider can't be read, so nobody can sign in with it",
			);
			return connectProvider(plugin);
		});

	return () => Promise.all(plugins.map(connectWhatCanBeRead));
};
