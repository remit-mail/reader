import { AuthResultVerdict } from "@remit/domain-enums";

export interface ClassifierHeader {
	name: string;
	value: string;
}

type Verdict = (typeof AuthResultVerdict)[keyof typeof AuthResultVerdict];

/** The authentication results that count for the message. */
export interface ClassifierAuthentication {
	dmarc?: Verdict;
	spf?: Verdict;
	dkim?: Verdict;
	arc?: Verdict;
	signerDomain?: string;
}

export interface ClassifierMessage {
	headers: readonly ClassifierHeader[];
	authentication: ClassifierAuthentication;
	text: string;
}

const BODY_WORD_LIMIT = 1_500;

const SENT_HEADERS = new Set(["from", "to", "subject", "date"]);

const isSentHeader = (name: string): boolean => {
	const lower = name.toLowerCase();
	return SENT_HEADERS.has(lower) || lower.startsWith("list-");
};

/**
 * One line with the results that count, or none. The raw header never goes
 * out, because the sender may have written it.
 */
const authenticationLines = ({
	dmarc,
	spf,
	dkim,
	arc,
	signerDomain,
}: ClassifierAuthentication): string[] => {
	const results = Object.entries({ dmarc, spf, dkim, arc }).flatMap(
		([method, verdict]) =>
			verdict === undefined || verdict === AuthResultVerdict.None
				? []
				: [`${method}=${verdict.toLowerCase()}`],
	);
	if (signerDomain) results.push(`signer=${signerDomain}`);
	return results.length === 0
		? []
		: [`Authentication-Results: ${results.join("; ")}`];
};

const bodySlice = (text: string): string => {
	let end = 0;
	let count = 0;
	for (const word of text.matchAll(/\S+/g)) {
		if (count === BODY_WORD_LIMIT) break;
		end = word.index + word[0].length;
		count++;
	}
	return text.slice(0, end);
};

export const countWords = (text: string): number =>
	text.match(/\S+/g)?.length ?? 0;

/** One line per header: an encoded line break in a value can't start another. */
const headerLine = ({ name, value }: ClassifierHeader): string =>
	`${name}: ${value.replace(/\s+/g, " ")}`;

export const classifierRequestText = (message: ClassifierMessage): string => {
	const headerLines = message.headers
		.filter((header) => isSentHeader(header.name))
		.map(headerLine);
	const lines = [
		...headerLines,
		...authenticationLines(message.authentication),
	];
	return `${lines.join("\n")}\n\n${bodySlice(message.text)}`;
};
