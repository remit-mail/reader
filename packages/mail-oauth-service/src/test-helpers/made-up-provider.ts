import { AccountService, CanonicalMailboxRole } from "@remit/domain-enums";
import type { AccountProvider } from "../provider.js";

const { Mail, Calendar } = AccountService;

/**
 * A provider that remit has never heard of, for tests that need any. Whoever
 * signs in gives everything they are asked for.
 */
export const madeUpProvider = (
	facts: Partial<AccountProvider> = {},
): AccountProvider => ({
	key: "example",
	name: "Example",
	look: { logo: "<svg/>", description: "Example mail.", pages: [] },
	outsideClassificationNeedsConsent: false,
	signIn: {
		authorizationUrl: ({ state, services }) =>
			`https://example.test/authorize?${new URLSearchParams({ state, scope: services.join(" ") })}`,
		redeem: async (_code, services) => ({
			providerAccountId: "example-person-1",
			email: "person@example.com",
			refreshToken: "refresh-token",
			grantedScopes: [...services],
		}),
		servicesGranted: (scopes) =>
			[Mail, Calendar].filter((service) => scopes.includes(service)),
		refresh: async (token, service) => ({
			accessToken: `access for ${token}`,
			expiresAt: Math.floor(Date.now() / 1000) + 3600,
			grantedScopes: [service],
		}),
		sameMailbox: (a, b) => a.toLowerCase() === b.toLowerCase(),
	},
	mailServer: {
		imapHosts: ["imap.example.test", "imap2.example.test"],
		trustedAuthservIds: ["mx.example.test"],
		spamCheckKeepsOutOf: [
			CanonicalMailboxRole.Junk,
			CanonicalMailboxRole.Trash,
		],
	},
	mail: {
		imap: { host: "imap.example.test", port: 993, tls: true, startTls: false },
		smtp: { host: "smtp.example.test", port: 465, tls: true, startTls: false },
		savesSentCopy: false,
	},
	...facts,
});
