export const TEXT_PART_LENGTH = 20_000;

export interface TextPart {
	text: string;
	truncated: boolean;
	/** Where the next part starts, when there is one. */
	nextOffset?: number;
	length: number;
}

const HIGH_SURROGATE = /[\uD800-\uDBFF]$/;

/** One part of a long text, in characters. It never splits an emoji in two. */
export const textPart = (
	text: string,
	offset = 0,
	maxLength = TEXT_PART_LENGTH,
): TextPart => {
	const cut = text.slice(offset, offset + maxLength);
	const end = offset + cut.length;
	const truncated = end < text.length;
	const splits = truncated && cut.length > 1 && HIGH_SURROGATE.test(cut);
	return {
		text: splits ? cut.slice(0, -1) : cut,
		truncated,
		...(truncated && { nextOffset: splits ? end - 1 : end }),
		length: text.length,
	};
};
