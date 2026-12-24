import type { ClassifierScoreItem, SpamRequest } from "@remit/data-ports";
import { AuthResultVerdict, ProviderSpamVerdict } from "@remit/domain-enums";
import type { HeaderValue, ParsedMail } from "mailparser";
import { isProviderSpamHeader } from "../classifier/classifier-gate.js";
import {
	type AuthenticationEvidence,
	extractProviderSpam,
} from "../heuristics/classifyByHeaders.js";
import type { Tldts } from "./display-name.js";
import { linksOf } from "./links.js";
import { sendingHop } from "./sending-hop.js";

type SpamHeader = SpamRequest["message"]["headers"][number];

/** What Remit knows beyond the message itself. */
export interface SpamFacts {
	rcpt: string[];
	receivedAt: number;
	knownSender: boolean;
	senderMessagesSeen: number;
	senderDomainMessagesSeen: number;
	senderDomainRegisteredAt: string | undefined;
	classifierScores: ClassifierScoreItem[];
	modelAllowed: boolean;
}

export const UNVERIFIED = "unverified";

const rawValue = (line: string): string =>
	line
		.slice(line.indexOf(":") + 1)
		.replace(/\r?\n[ \t]+/g, " ")
		.trim();

const decodedValue = (
	value: HeaderValue,
	index: number,
): string | undefined => {
	const item = Array.isArray(value) ? value[index] : value;
	if (typeof item === "string") return item;
	if (typeof item === "object" && item !== null && "text" in item) {
		return typeof item.text === "string" ? item.text : undefined;
	}
	return undefined;
};

/**
 * Every header line in order, with the value mailparser decoded where it
 * decodes one (encoded words, address lists), and the unfolded raw value
 * where it parses the header into a structure instead.
 */
const headersOf = (parsed: ParsedMail): SpamHeader[] => {
	const seen = new Map<string, number>();
	return parsed.headerLines.map(({ key, line }) => {
		const index = seen.get(key) ?? 0;
		seen.set(key, index + 1);
		const value = parsed.headers.get(key);
		const decoded =
			value === undefined ? undefined : decodedValue(value, index);
		return {
			name: line.slice(0, line.indexOf(":")).trim(),
			value: decoded ?? rawValue(line),
		};
	});
};

const header = (headers: readonly SpamHeader[], name: string) =>
	headers.find((entry) => entry.name.toLowerCase() === name);

const providerVerdictOf = (parsed: ParsedMail) => {
	const provider = extractProviderSpam(parsed);
	if (provider === null)
		return { verdict: ProviderSpamVerdict.Absent, score: "" };
	return {
		verdict: provider.classified
			? ProviderSpamVerdict.Spam
			: ProviderSpamVerdict.Clean,
		score: provider.score ?? "",
	};
};

/**
 * The spam request for one message (RFC 041). Remit parses the message once
 * and sends the parts, so a backend needs no MIME parser.
 */
export const buildSpamRequest = (
	parsed: ParsedMail,
	raw: Buffer,
	authentication: AuthenticationEvidence,
	facts: SpamFacts,
	tldts: Tldts,
): SpamRequest => {
	const headers = headersOf(parsed);
	const html = typeof parsed.html === "string" ? parsed.html : "";
	const text = parsed.text ?? "";
	const returnPath = header(headers, "return-path")?.value ?? "";
	const { signerDomain } = authentication;
	return {
		message: {
			// Only rspamd reads the mail as it was sent.
			get raw() {
				return raw.toString("base64");
			},
			headers,
			text,
			html,
			links: linksOf(html, text),
		},
		envelope: {
			mailFrom: returnPath.replace(/[<>]/g, "").trim().toLowerCase(),
			rcpt: facts.rcpt,
			...sendingHop(headers),
		},
		authentication: {
			dmarc: authentication.dmarc ?? AuthResultVerdict.None,
			spf: authentication.spf ?? AuthResultVerdict.None,
			dkim: authentication.dkim ?? AuthResultVerdict.None,
			arc: authentication.arc ?? AuthResultVerdict.None,
			signerDomain: signerDomain
				? (tldts.getDomain(signerDomain) ?? signerDomain)
				: UNVERIFIED,
			envelopeDomain: authentication.envelopeDomain ?? "",
		},
		provider: {
			...providerVerdictOf(parsed),
			headers: headers.filter((entry) => isProviderSpamHeader(entry.name)),
		},
		context: {
			knownSender: facts.knownSender,
			senderMessagesSeen: facts.senderMessagesSeen,
			senderDomainMessagesSeen: facts.senderDomainMessagesSeen,
			...(facts.senderDomainRegisteredAt !== undefined
				? { senderDomainRegisteredAt: facts.senderDomainRegisteredAt }
				: {}),
			receivedAt: new Date(facts.receivedAt).toISOString(),
			classifierScores: facts.classifierScores,
			modelAllowed: facts.modelAllowed,
		},
	};
};
