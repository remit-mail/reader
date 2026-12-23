/** A word, with the group set when it is an address. */
const WORD_OR_ADDRESS =
	/[^\s@<>()[\],;:"'\\]+(@[^\s@<>()[\],;:"'\\]+\.[^\s@<>()[\],;:"'\\.]{2,})?/gu;

const DELIMITER_PAIR_LEFT_EMPTY = /[<([{"']\s*[>)\]}"']/gu;

const LEADING_OR_TRAILING_SEPARATORS =
	/^[\s,;:|/\\-]+|(?<![\s,;:|/\\-])[\s,;:|/\\-]+$/gu;

const tidyAfterAddressRemoval = (text: string): string =>
	text
		.replace(DELIMITER_PAIR_LEFT_EMPTY, " ")
		.replace(/\s+/gu, " ")
		.replace(LEADING_OR_TRAILING_SEPARATORS, "")
		.trim();

const carriesAddressOtherThan = (
	text: string,
	ownAddress: string | undefined,
): boolean => {
	for (const [word, host] of text.matchAll(WORD_OR_ADDRESS)) {
		if (host && word.toLowerCase() !== ownAddress) return true;
	}
	return false;
};

export const storedDisplayName = (
	displayName: string | undefined,
	normalizedEmail: string | undefined,
): string => {
	if (!displayName) return "";
	const ownAddress = normalizedEmail?.toLowerCase();
	if (!carriesAddressOtherThan(displayName, ownAddress)) return displayName;

	const remainder = tidyAfterAddressRemoval(
		displayName.replace(WORD_OR_ADDRESS, (word, host) =>
			host && word.toLowerCase() !== ownAddress ? " " : word,
		),
	);
	if (!remainder || carriesAddressOtherThan(remainder, ownAddress)) return "";
	return remainder;
};
