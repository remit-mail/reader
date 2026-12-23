/** How much of the address headers of one mail is read, all its parts together. */
export const ADDRESS_HEADER_BYTES = 32 * 1024;

/** No longer address can be sent to. */
const ADDRESS_LENGTH = 320;

/** How much is kept of a sender's name that does not fit. */
const NAME_LENGTH = 1024;

/** A header as mailparser takes it, one character for every byte. */
export interface HeaderLine {
	key: string;
	line: string;
}

/** The headers mailparser reads as addresses. It reads every `List-` header that way too. */
const ADDRESS_HEADER =
	/^(?:(?:from|to|cc|bcc|sender|reply-to|delivered-to|return-path|disposition-notification-to)$|list-)/;

interface FoundAddress {
	/** Right after its bracket, or after the last name in front of it. */
	start: number;
	at: number;
	isBracketed: boolean;
}

/** Whether an `@` has something of an address on both sides, or space or a comment. */
const joinsAddress = (line: string, at: number): boolean => {
	const before = line.slice(Math.max(0, at - ADDRESS_LENGTH), at).trimEnd();
	const after = line.slice(at + 1, at + 1 + ADDRESS_LENGTH).trimStart();
	return /[^@<>(,;:]$/.test(before) && /^[^@<>),;:"]/.test(after);
};

/**
 * The first address of a header, without holding more than one. An address in
 * brackets goes before one in the text next to it, and text in quotes or in a
 * comment holds none.
 */
const firstAddress = (line: string): FoundAddress | undefined => {
	let start = line.indexOf(":") + 1;
	let inText: FoundAddress | undefined;
	let inBrackets: FoundAddress | undefined;
	let isQuoted = false;
	let isBracketed = false;
	let comments = 0;
	for (let i = start; i < line.length; i++) {
		const character = line[i];
		if (isQuoted || comments > 0) {
			if (character === "\\") i++;
			else if (isQuoted) isQuoted = character !== '"';
			else if (character === "(") comments++;
			else if (character === ")") comments--;
			// `"a name"@example.com` is an address with its quotes.
			const isName = !isBracketed && line[i + 1] !== "@";
			if (isName && !isQuoted && comments === 0) start = i + 1;
		} else if (character === '"') {
			isQuoted = true;
			if (!isBracketed) start = i;
		} else if (character === "(") {
			comments = 1;
		} else if (character === "@") {
			if (!joinsAddress(line, i)) continue;
			if (isBracketed) inBrackets ??= { start, at: i, isBracketed };
			else inText ??= { start, at: i, isBracketed };
		} else if (character === "<") {
			isBracketed = true;
			inBrackets = undefined;
			start = i + 1;
		} else if (character === ">") {
			if (inBrackets) return inBrackets;
			isBracketed = false;
			start = i + 1;
		} else if (!isBracketed && (character === "," || character === ";")) {
			if (inText) return inText;
			start = i + 1;
		}
	}
	return inBrackets ?? inText;
};

/** A header with nothing but its first address, and the start of the name with it. */
const firstAddressOnly = (line: string): string | undefined => {
	const found = firstAddress(line);
	if (!found) return undefined;
	const { start, at, isBracketed } = found;
	const colon = line.indexOf(":") + 1;
	const name = line
		.slice(colon, Math.min(start, colon + NAME_LENGTH))
		.replace(/["\\<]/g, "")
		.trim();
	const mailbox = line.slice(Math.max(start, at - ADDRESS_LENGTH), at);
	const [domain] = line.slice(at, at + ADDRESS_LENGTH).split(/[,;<>"]/, 1);
	const address = `${mailbox}${domain}`;
	return `${line.slice(0, colon)} "${name}" ${isBracketed ? `<${address}>` : address}`;
};

/**
 * Bounds the address headers of one mail. A header that does not fit is left out
 * whole, with every other line of the same header. The sender is read first, and
 * keeps its first address whatever the length of its name.
 */
export const addressHeaderBound = (): ((
	lines: readonly HeaderLine[],
) => HeaderLine[]) => {
	let left = ADDRESS_HEADER_BYTES;
	const fits = (length: number): boolean => {
		if (length > left) return false;
		left -= length;
		return true;
	};
	/** Only the first one counts, for mailparser as well. */
	const senderOf = (lines: readonly HeaderLine[]): HeaderLine[] => {
		const from = lines.find(({ key }) => key === "from");
		if (!from || fits(from.line.length)) return from ? [from] : [];
		const line = firstAddressOnly(from.line);
		return line !== undefined && fits(line.length) ? [{ ...from, line }] : [];
	};
	return (lines) => {
		const sender = senderOf(lines);
		const lengths = new Map<string, number>();
		for (const { key, line } of lines) {
			if (key === "from" || !ADDRESS_HEADER.test(key)) continue;
			lengths.set(key, (lengths.get(key) ?? 0) + line.length);
		}
		const leftOut = new Set(["from"]);
		for (const [key, length] of lengths) {
			if (!fits(length)) leftOut.add(key);
		}
		return [...sender, ...lines.filter(({ key }) => !leftOut.has(key))];
	};
};
