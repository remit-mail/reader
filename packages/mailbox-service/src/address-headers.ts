/** How much of the address headers of one mail is read, all its parts together. */
export const ADDRESS_HEADER_BYTES = 32 * 1024;

/** A header as mailparser takes it, one character for every byte. */
export interface HeaderLine {
	key: string;
	line: string;
}

/** The headers mailparser reads as addresses. It reads every `List-` header that way too. */
const ADDRESS_HEADER =
	/^(?:(?:from|to|cc|bcc|sender|reply-to|delivered-to|return-path|disposition-notification-to)$|list-)/;

/**
 * A sender header with its first address alone, as it was written. Entries without
 * an address are skipped.
 */
const firstSender = (line: string): string | undefined => {
	const name = line.indexOf(":") + 1;
	let start = name;
	let isQuoted = false;
	let isBracketed = false;
	let isGroup = false;
	let hasAddress = false;
	let comments = 0;
	for (let i = start; i < line.length; i++) {
		const character = line[i];
		if (character === "@" && comments === 0) hasAddress = true;
		else if (isQuoted || comments > 0) {
			if (character === "\\") i++;
			else if (isQuoted) isQuoted = character !== '"';
			else if (character === "(") comments++;
			else if (character === ")") comments--;
		} else if (character === '"') isQuoted = true;
		else if (character === "(") comments = 1;
		else if (character === "<") isBracketed = true;
		else if (character === ">") isBracketed = false;
		else if (!hasAddress) {
			if (!isBracketed && /[,;:]/.test(character)) start = i + 1;
		} else if (character === ":") isGroup ||= !isBracketed;
		// In a group a semicolon ends an open bracket as well.
		else if (
			isBracketed ? isGroup && character === ";" : /[,;]/.test(character)
		) {
			return line.slice(0, name) + line.slice(start, i);
		}
	}
	return hasAddress ? line.slice(0, name) + line.slice(start) : undefined;
};

/**
 * Bounds the address headers of one mail. A header that does not fit is left out
 * whole, with every other line of the same header. The sender is read first, and
 * that of the mail itself keeps its first address whatever the length of its name.
 */
export const addressHeaderBound = (): ((
	lines: readonly HeaderLine[],
) => HeaderLine[]) => {
	let left = ADDRESS_HEADER_BYTES;
	let isMailItself = true;
	const fits = (length: number): boolean => {
		if (length > left) return false;
		left -= length;
		return true;
	};
	/** Only the first one counts, for mailparser as well. */
	const senderOf = (lines: readonly HeaderLine[]): HeaderLine[] => {
		const from = lines.find(({ key }) => key === "from");
		if (!from || fits(from.line.length)) return from ? [from] : [];
		const line = isMailItself ? firstSender(from.line) : undefined;
		if (line === undefined) return [];
		left = Math.max(0, left - line.length);
		return [{ ...from, line }];
	};
	return (lines) => {
		const sender = senderOf(lines);
		isMailItself = false;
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
