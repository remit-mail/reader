import { mailServerAt, type ProviderList } from "@remit/mail-oauth-service";

const isUnder = (name: string, domain: string): boolean =>
	name === domain || name.endsWith(`.${domain}`);

/** Mail servers that a person can only use with a password. */
const PASSWORD_SERVERS: readonly {
	hosts: readonly string[];
	authservIds: readonly string[];
}[] = [
	{
		hosts: ["mail.me.com"],
		authservIds: [
			"arc.icloud.com",
			"dmarc.icloud.com",
			"dkim-verifier.icloud.com",
			"spf.icloud.com",
		],
	},
	{ hosts: ["yahoo.com", "aol.com"], authservIds: [".yahoo.com"] },
	{ hosts: ["fastmail.com"], authservIds: [".messagingengine.com"] },
	{ hosts: ["one.com"], authservIds: [".one.com"] },
];

/**
 * Names whose Authentication-Results count for an account on this IMAP host. A
 * name that starts with a dot is an ending, for a provider that names each server
 * differently. Any other name counts only as it is written here; iCloud has one
 * per check.
 * Any other mail server has none: a server that writes no such header does not
 * remove a forged one either, so its own name proves nothing (RFC 8601, section
 * 7.1).
 */
export const trustedAuthservIds = async (
	providers: ProviderList,
	imapHost: string,
): Promise<readonly string[]> =>
	(await mailServerAt(providers, imapHost))?.trustedAuthservIds ??
	PASSWORD_SERVERS.find(({ hosts }) =>
		hosts.some((host) => isUnder(imapHost.toLowerCase(), host)),
	)?.authservIds ??
	[];

export const isTrustedAs = (authservId: string, name: string): boolean =>
	name.startsWith(".") ? authservId.endsWith(name) : authservId === name;
