const isUnder = (name: string, domain: string): boolean =>
	name === domain || name.endsWith(`.${domain}`);

const PROVIDERS: readonly {
	hosts: readonly string[];
	authservIds: readonly string[];
}[] = [
	{ hosts: ["gmail.com", "googlemail.com"], authservIds: ["mx.google.com"] },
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
 * 7.1). Microsoft has none, because it writes its header without a name and does
 * not document that it removes one a sender wrote:
 * https://learn.microsoft.com/en-us/defender-office-365/message-headers-eop-mdo#authentication-results-message-header
 */
export const trustedAuthservIds = (imapHost: string): readonly string[] =>
	PROVIDERS.find(({ hosts }) =>
		hosts.some((host) => isUnder(imapHost.toLowerCase(), host)),
	)?.authservIds ?? [];

export const isTrustedAs = (authservId: string, name: string): boolean =>
	name.startsWith(".") ? authservId.endsWith(name) : authservId === name;
