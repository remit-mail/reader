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
 * Bounds the address headers of one mail. The sender of a part is read first. A
 * header that does not fit keeps its first whole addresses, and what comes after
 * the bound is left out.
 */
export const addressHeaderBound = (): ((
	lines: readonly HeaderLine[],
) => HeaderLine[]) => {
	let left = ADDRESS_HEADER_BYTES;
	const within = (header: HeaderLine): HeaderLine[] => {
		const { key, line } = header;
		if (line.length <= left) {
			left -= line.length;
			return [header];
		}
		const read = line.slice(0, line.lastIndexOf(",", left - 1) + 1);
		left = 0;
		return read === "" ? [] : [{ key, line: read }];
	};
	return (lines) => {
		const from = lines.filter(({ key }) => key === "from").flatMap(within);
		const others = lines
			.filter(({ key }) => key !== "from")
			.flatMap((header) =>
				ADDRESS_HEADER.test(header.key) ? within(header) : [header],
			);
		return [...from, ...others];
	};
};
