import { AuthResultVerdict, MessageCategory } from "@remit/domain-enums";
import type { Attachment, HeaderLines, Headers, ParsedMail } from "mailparser";
import {
	type AuthenticationResult,
	type AuthenticationSource,
	countedAuthenticationResults,
} from "./authenticationResults.js";
import { hasMachineHeader, isMachineLocalPart } from "./machineSenders.js";
import { SOCIAL_DOMAINS } from "./socialDomains.js";
import { TRANSACTIONAL_DOMAINS } from "./transactionalDomains.js";

type Category = (typeof MessageCategory)[keyof typeof MessageCategory];
type AuthVerdictValue =
	(typeof AuthResultVerdict)[keyof typeof AuthResultVerdict];

export interface MessageAuthResult {
	dmarc?: AuthVerdictValue;
	spf?: AuthVerdictValue;
	dkim?: AuthVerdictValue;
}

/**
 * What the counted Authentication-Results headers say about a message: the
 * verdicts and two identities. `signerDomain` is the domain of a passing DKIM
 * signature, one that aligns with the From domain when there is one, else the
 * first. `envelopeDomain` is the SPF-checked `smtp.mailfrom`, falling back to
 * `smtp.helo`.
 */
export interface AuthenticationEvidence extends MessageAuthResult {
	source: AuthenticationSource;
	arc: AuthVerdictValue | undefined;
	signerDomain: string | undefined;
	envelopeDomain: string | undefined;
}

export interface MessageProviderSpam {
	classified: boolean;
	score?: string;
	source?: string;
}

/**
 * Structured sender-authenticity signal from a DKIM signature the receiving
 * server checked. Without one there is no signal and no value.
 */
export interface MessageAuthenticity {
	/** Domain of the From header address */
	fromDomain: string;
	/** True when `signerDomain` does not align with the From domain */
	dkimMismatch: boolean;
	/** Domain of the checked signature */
	signerDomain: string;
}

/**
 * Header-only classification. Pure function. First match wins. Mail no rule
 * matches stays `uncategorized` until the category classifier answers.
 *
 * Rules are ordered most-specific-signal first. Two properties drive the
 * order, and both were violated by the original table (issue #45):
 *
 * - A signal that identifies WHO sent the mail (calendar part, allow-listed
 *   domain) outranks a signal that only says the mail was sent in bulk.
 * - `Precedence` and `Auto-Submitted` say "a machine sent this", which is true
 *   of nearly every newsletter, marketing blast, and platform notification.
 *   Ranking them first collapsed `newsletter`, `marketing`, `social` and
 *   `transactional` into `automated`, leaving those buckets empty.
 *
 * 1. `Content-Type: text/calendar` part anywhere → `transactional`
 * 2. From-domain in TRANSACTIONAL_DOMAINS → `transactional`
 * 3. From-domain in SOCIAL_DOMAINS → `social`
 * 4. `List-Unsubscribe` AND `List-Id` → `newsletter`
 * 5. `List-Unsubscribe` only → `marketing`
 * 6. `Auto-Submitted: auto-generated|auto-replied` → `automated`
 * 7. `Precedence: bulk|list|junk` → `automated`
 * 8. Machine sender (no-reply local-part, `Feedback-ID`,
 *    `X-Auto-Response-Suppress`) → `automated`
 * 9. fallback → `uncategorized`
 */
export const classifyByHeaders = (parsed: ParsedMail): Category => {
	const headers = parsed.headers;
	const lines = parsed.headerLines;

	if (hasCalendarPart(parsed.attachments)) return MessageCategory.transactional;

	const fromDomain = getFromDomain(parsed);

	if (fromDomain && domainMatches(fromDomain, TRANSACTIONAL_DOMAINS)) {
		return MessageCategory.transactional;
	}

	if (fromDomain && domainMatches(fromDomain, SOCIAL_DOMAINS)) {
		return MessageCategory.social;
	}

	const hasListUnsubscribe = hasHeaderLine(lines, "list-unsubscribe");
	const hasListId = hasHeaderLine(lines, "list-id");

	if (hasListUnsubscribe && hasListId) return MessageCategory.newsletter;
	if (hasListUnsubscribe) return MessageCategory.marketing;

	if (matchesAutoSubmitted(headers)) return MessageCategory.automated;
	if (matchesPrecedence(headers)) return MessageCategory.automated;
	if (isMachineSender(parsed, lines)) return MessageCategory.automated;

	return MessageCategory.uncategorized;
};

/**
 * Compares the checked signature with the From domain. `null` when either is
 * missing: absence means "no signal", not "mismatch: false".
 */
export const extractAuthenticity = (
	parsed: ParsedMail,
	{ signerDomain }: Pick<AuthenticationEvidence, "signerDomain">,
): MessageAuthenticity | null => {
	const fromDomain = getFromDomain(parsed);
	if (!fromDomain || !signerDomain) return null;
	return {
		fromDomain,
		dkimMismatch: !domainsAligned(signerDomain, fromDomain),
		signerDomain,
	};
};

const RESULTS_BY_FAVOURABILITY = [
	"fail",
	"softfail",
	"neutral",
	"none",
	"unrecognised",
	"pass",
] as const;

type RankedResult = (typeof RESULTS_BY_FAVOURABILITY)[number];

const VERDICT_BY_RESULT: ReadonlyMap<RankedResult, AuthVerdictValue> = new Map([
	["fail", AuthResultVerdict.Fail],
	["softfail", AuthResultVerdict.Softfail],
	["neutral", AuthResultVerdict.Neutral],
	["none", AuthResultVerdict.None],
	["pass", AuthResultVerdict.Pass],
]);

const isRankedResult = (result: string): result is RankedResult =>
	(RESULTS_BY_FAVOURABILITY as readonly string[]).includes(result);

const rankOf = (result: string): number =>
	RESULTS_BY_FAVOURABILITY.indexOf(
		isRankedResult(result) ? result : "unrecognised",
	);

const leastFavourableVerdict = (
	results: AuthenticationResult[],
): AuthVerdictValue | undefined => {
	if (results.length === 0) return undefined;
	const worst = Math.min(...results.map((r) => rankOf(r.result)));
	return VERDICT_BY_RESULT.get(RESULTS_BY_FAVOURABILITY[worst]);
};

const DNS_NAME =
	/^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)+$/;

/** The value as a DNS name, or `null`: it goes into text the models read. */
const normaliseDomain = (value: string | undefined): string | null => {
	if (value === undefined) return null;
	const domain = value.trim().toLowerCase().replace(/\.$/, "");
	return DNS_NAME.test(domain) ? domain : null;
};

const identityDomain = (value: string | undefined): string | null => {
	if (value === undefined) return null;
	const at = value.lastIndexOf("@");
	if (at < 0) return null;
	return normaliseDomain(value.slice(at + 1));
};

const dkimSigningDomain = (result: AuthenticationResult): string | null => {
	const signing = normaliseDomain(result.properties.get("header.d"));
	const hasSigning = result.properties.has("header.d");
	const hasIdentity = result.properties.has("header.i");
	const identity = identityDomain(result.properties.get("header.i"));
	if (hasSigning && signing === null) return null;
	if (hasIdentity && identity === null) return null;
	if (signing === null) return identity;
	if (identity === null) return signing;
	const identityWithinSigning =
		identity === signing || identity.endsWith(`.${signing}`);
	return identityWithinSigning ? signing : null;
};

const dkimResultsForFrom = (
	results: AuthenticationResult[],
	fromDomain: string | null,
): AuthenticationResult[] => {
	if (!fromDomain) return results;
	const aligned = results.filter((r) => {
		const domain = dkimSigningDomain(r);
		return domain !== null && domainsAligned(domain, fromDomain);
	});
	return aligned.length > 0 ? aligned : results;
};

/**
 * The one reading of a message's Authentication-Results. Headers under a
 * trusted name count in full and together. Without one, whatever helps the
 * sender is left out: a pass, and a signature that aligns with the From
 * domain. Any sender can write those. The sender can also repeat the
 * receiver's name there, so each header picks its own DKIM result and none
 * hides another one's failure.
 */
export const extractAuthResult = (
	parsed: ParsedMail,
	trustedNames: readonly string[],
): AuthenticationEvidence => {
	const { source, headers } = countedAuthenticationResults(
		parsed.headerLines
			.filter((l) => l.key.toLowerCase() === "authentication-results")
			.map((l) => stripHeaderName(l.line)),
		trustedNames,
	);
	const trusted = source === "Provider";
	const fromDomain = getFromDomain(parsed);
	const all = headers.flatMap((h) => h.results);
	const byMethod = (
		results: AuthenticationResult[],
		method: string,
	): AuthenticationResult[] => results.filter((r) => r.method === method);
	const verdictOf = (
		results: AuthenticationResult[],
	): AuthVerdictValue | undefined => {
		const verdict = leastFavourableVerdict(results);
		return verdict === AuthResultVerdict.Pass && !trusted ? undefined : verdict;
	};

	const signers = byMethod(all, "dkim")
		.filter((r) => r.result === "pass")
		.map(dkimSigningDomain)
		.filter((domain) => domain !== null);
	const alignsWithFrom = (domain: string): boolean =>
		fromDomain !== null && domainsAligned(domain, fromDomain);
	const spf = byMethod(all, "spf").find((r) => trusted || r.result !== "pass");
	const mailFrom = spf?.properties.get("smtp.mailfrom");

	return {
		source,
		signerDomain: trusted
			? (signers.find(alignsWithFrom) ?? signers[0])
			: signers.find((domain) => !alignsWithFrom(domain)),
		envelopeDomain:
			(mailFrom?.includes("@")
				? identityDomain(mailFrom)
				: normaliseDomain(mailFrom ?? spf?.properties.get("smtp.helo"))) ??
			undefined,
		dmarc: verdictOf(byMethod(all, "dmarc")),
		spf: verdictOf(byMethod(all, "spf")),
		dkim: verdictOf(
			(trusted ? [all] : headers.map((h) => h.results)).flatMap((results) =>
				dkimResultsForFrom(byMethod(results, "dkim"), fromDomain),
			),
		),
		arc: verdictOf(byMethod(all, "arc")),
	};
};

/**
 * Extract provider spam-filter signal from X-SpamExperts-Class, X-Spam-Status,
 * or X-HalOne-Spam-Probability headers. Returns null when none are present.
 */
export const extractProviderSpam = (
	parsed: ParsedMail,
): MessageProviderSpam | null => {
	const lines = parsed.headerLines;

	const spamExperts = lines.find(
		(l) => l.key.toLowerCase() === "x-spamexperts-class",
	);
	if (spamExperts) {
		const value = stripHeaderName(spamExperts.line).trim().toLowerCase();
		return {
			classified: value === "spam",
			source: "x-spamexperts-class",
		};
	}

	const spamStatus = lines.find((l) => l.key.toLowerCase() === "x-spam-status");
	if (spamStatus) {
		const text = stripHeaderName(spamStatus.line).trim();
		const classified = text.toLowerCase().startsWith("yes");
		const scoreMatch = text.match(/score=([\d.+-]+)/i);
		return {
			classified,
			score: scoreMatch ? scoreMatch[1] : undefined,
			source: "x-spam-status",
		};
	}

	const halOne = lines.find(
		(l) => l.key.toLowerCase() === "x-halone-spam-probability",
	);
	if (halOne) {
		const value = stripHeaderName(halOne.line).trim();
		return {
			classified: parseFloat(value) > 0.5,
			score: value,
			source: "x-halone-spam-probability",
		};
	}

	return null;
};

/**
 * Returns true when a List-Unsubscribe header is present, indicating a
 * bulk/mailing-list sender.
 */
export const extractHasListUnsubscribe = (parsed: ParsedMail): boolean =>
	parsed.headerLines.some((l) => l.key.toLowerCase() === "list-unsubscribe");

const matchesAutoSubmitted = (headers: Headers): boolean => {
	const value = readStringHeader(headers, "auto-submitted");
	if (!value) return false;
	const normalized = value.split(";")[0].trim().toLowerCase();
	return normalized === "auto-generated" || normalized === "auto-replied";
};

const matchesPrecedence = (headers: Headers): boolean => {
	const value = readStringHeader(headers, "precedence");
	if (!value) return false;
	const normalized = value.trim().toLowerCase();
	return (
		normalized === "bulk" || normalized === "list" || normalized === "junk"
	);
};

const hasCalendarPart = (attachments: Attachment[] | undefined): boolean => {
	if (!attachments) return false;
	for (const att of attachments) {
		if ((att.contentType ?? "").toLowerCase().startsWith("text/calendar")) {
			return true;
		}
	}
	return false;
};

/**
 * Whether the sender is a machine that does not read replies — a no-reply
 * local-part, or a header only bulk/notification infrastructure sets. This is
 * what routes platform notifications (npm, CI, password resets) to `automated`
 * instead of leaving them `uncategorized`; they carry no list or bulk headers.
 */
const isMachineSender = (parsed: ParsedMail, lines: HeaderLines): boolean => {
	if (hasMachineHeader(lines.map((line) => line.key))) return true;
	const localPart = getFromLocalPart(parsed);
	return localPart !== null && isMachineLocalPart(localPart);
};

const getFromLocalPart = (parsed: ParsedMail): string | null => {
	const address = parsed.from?.value?.[0]?.address;
	if (!address) return null;
	const at = address.lastIndexOf("@");
	if (at <= 0) return null;
	return address.slice(0, at);
};

const getFromDomain = (parsed: ParsedMail): string | null => {
	const from = parsed.from;
	if (!from || !from.value || from.value.length === 0) return null;
	const address = from.value[0]?.address;
	if (!address) return null;
	const at = address.lastIndexOf("@");
	if (at < 0 || at === address.length - 1) return null;
	return address.slice(at + 1).toLowerCase();
};

const domainMatches = (
	domain: string,
	allowList: readonly string[],
): boolean => {
	for (const entry of allowList) {
		if (domain === entry || domain.endsWith(`.${entry}`)) return true;
	}
	return false;
};

/**
 * Whether a signing domain aligns with the From domain: equal, or one is a
 * subdomain of the other (parent/child). A legitimate re-mailer signing under
 * a subdomain is not suspicious, so either direction counts as aligned.
 */
const domainsAligned = (signingDomain: string, fromDomain: string): boolean =>
	signingDomain === fromDomain ||
	fromDomain.endsWith(`.${signingDomain}`) ||
	signingDomain.endsWith(`.${fromDomain}`);

const stripHeaderName = (line: string): string => {
	const idx = line.indexOf(":");
	return idx >= 0 ? line.slice(idx + 1).trim() : line;
};

const hasHeaderLine = (lines: HeaderLines, name: string): boolean => {
	const lc = name.toLowerCase();
	for (const line of lines) {
		if (line.key.toLowerCase() === lc) return true;
	}
	return false;
};

const readStringHeader = (
	headers: Headers,
	key: string,
): string | undefined => {
	const value = headers.get(key);
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		const first = value[0];
		if (typeof first === "string") return first;
	}
	return undefined;
};
