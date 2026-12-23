/**
 * Snippet generation utilities for email threading.
 *
 * Extracts preview text from email bodies by removing quoted content
 * and normalizing whitespace.
 */

import type { ParsedMail } from "mailparser";
import { htmlToPreview } from "./html-text.js";

/** "From: … Sent: … To: …" on one line. */
const startsOutlookForward = (line: string): boolean => {
	const afterSent = /^From:.*?Sent:(.*)/i.exec(line)?.[1] ?? "";
	return /To:/i.test(afterSent);
};

const startsQuote = (line: string): boolean =>
	/^>/.test(line) ||
	/^On .+ wrote:$/i.test(line) ||
	/^-{3,}\s*Original Message\s*-{3,}$/i.test(line) ||
	/^_{3,}$/.test(line) || // Outlook separator
	startsOutlookForward(line);

/**
 * Remove quoted reply content from email body.
 *
 * Stops at common quote indicators:
 * - Lines starting with ">"
 * - "On ... wrote:" patterns
 * - "--- Original Message ---" separators
 * - Outlook-style underline separators
 */
export const removeQuotedContent = (text: string): string => {
	for (let start = 0; start <= text.length; ) {
		const lineEnd = text.indexOf("\n", start);
		const end = lineEnd === -1 ? text.length : lineEnd;
		if (startsQuote(text.slice(start, end))) {
			return text.slice(0, Math.max(start - 1, 0));
		}
		start = end + 1;
	}
	return text;
};

/** How much of a text is flattened at once. */
const TEXT_HELD = 4096;

/** What is new in a text on one line, or a longer start of it than `maxLength`. */
const flattenBody = (text: string, maxLength: number): string => {
	const body = removeQuotedContent(text);
	let flat = "";
	for (let at = 0; at < body.length; at += TEXT_HELD) {
		const piece = body.slice(at, at + TEXT_HELD).replace(/\s+/g, " ");
		const isApart = flat === "" || flat.endsWith(" ");
		flat += isApart ? piece.trimStart() : piece;
		if (flat.trimEnd().length > maxLength) break;
	}
	return flat.trimEnd();
};

/**
 * Generate a snippet from email text content.
 *
 * @param text - The text content (plain text or stripped HTML)
 * @param maxLength - Maximum snippet length (default 256)
 * @returns Truncated snippet with ellipsis if needed
 */
export const generateSnippet = (text: string, maxLength = 256): string => {
	const normalized = flattenBody(text, maxLength);

	if (normalized.length <= maxLength) {
		return normalized;
	}

	// Truncate at word boundary
	const truncated = normalized.slice(0, maxLength);
	const lastSpace = truncated.lastIndexOf(" ");

	// If no space found, just truncate
	if (lastSpace === -1) {
		return `${truncated.slice(0, maxLength - 1)}...`;
	}

	// Truncate at word boundary and add ellipsis
	return `${truncated.slice(0, lastSpace)}...`;
};

/**
 * The preview of a mail: the start of its plain text, or of its HTML when that is
 * the only part.
 */
export const extractSnippetFromEmail = (
	textContent: string | undefined,
	htmlContent: string | undefined,
	maxLength = 256,
): string =>
	generateSnippet(textContent || htmlToPreview(htmlContent ?? ""), maxLength);

const SEARCH_TEXT_LENGTH = 524288;

export const extractSearchText = (parsed: Pick<ParsedMail, "text">): string => {
	const text = flattenBody(parsed.text ?? "", SEARCH_TEXT_LENGTH);
	if (text.length <= SEARCH_TEXT_LENGTH) return text;
	const boundary = text.lastIndexOf(" ", SEARCH_TEXT_LENGTH);
	return text.slice(0, boundary > 0 ? boundary : SEARCH_TEXT_LENGTH);
};
