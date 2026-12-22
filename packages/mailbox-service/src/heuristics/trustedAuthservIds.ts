const isUnder = (name: string, domain: string): boolean =>
	name === domain || name.endsWith(`.${domain}`);

const PROVIDERS: readonly {
	hosts: readonly string[];
	authservIds: readonly string[];
}[] = [
	{ hosts: ["gmail.com", "googlemail.com"], authservIds: ["google.com"] },
	{ hosts: ["mail.me.com"], authservIds: ["icloud.com"] },
	{ hosts: ["yahoo.com", "aol.com"], authservIds: ["yahoo.com"] },
	{ hosts: ["fastmail.com"], authservIds: ["messagingengine.com"] },
	{ hosts: ["one.com"], authservIds: ["one.com"] },
];

/**
 * Domains whose Authentication-Results count for an account on this IMAP host.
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

export const isTrustedAuthservId = (
	authservId: string,
	trusted: readonly string[],
): boolean => trusted.some((domain) => isUnder(authservId, domain));
