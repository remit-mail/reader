import { and, or, type SQL, sql } from "drizzle-orm";
import { threadMessageSearchTable as fts } from "../search/thread-message-search.js";
import { containsFolded } from "./contains-folded.js";

// Text conditions over `thread_message_fts`, the FTS5 index in the tenant
// search database (#1420), tokenized `unicode61 remove_diacritics 2`: it
// indexes words, folding case and diacritics. A search term matches words that
// start with it, so "matt" finds "Matthijs", and a term the tokenizer splits
// ("ada@example") matches those words in a row.
//
// A term with no letter or digit has no word to match and falls back to a
// substring scan of the index's own copy of the text, as do the field-term
// narrowings, whose contract is substring. Substring scan, ASCII fold (C10).

/**
 * The text a search asks for, every part of it required. `words` are FTS5 query
 * expressions, which the index answers in date order. `scan` is read off each
 * document those leave.
 */
export interface TextCondition {
	words: readonly string[];
	scan?: SQL;
}

type TextColumn = "subject" | "sender" | "body";

// Quoted, so the term is tokenized as a phrase rather than read as FTS5 query
// grammar; the trailing `*` makes its last word a prefix.
const ftsPrefixPhrase = (term: string): string =>
	`"${term.replace(/"/g, '""')}" *`;

const hasWord = (term: string): boolean => /[\p{L}\p{N}]/u.test(term);

const isAscii = (term: string): boolean =>
	[...term].every((char) => (char.codePointAt(0) ?? 0) < 128);

/**
 * Whether a field term can be pushed into the query without dropping a row the
 * caller's own matcher would accept. The narrowing is a substring match, and
 * SQLite's `lower()` folds ASCII only: `é` never matches a stored `CAFÉ`, so a
 * non-ASCII term is not narrowable and the caller widens instead (#459).
 */
export const isNarrowableTerm = (term: string): boolean => isAscii(term);

// The terms travel in one parameter, however many a search holds: a statement
// on Cloudflare binds 100.
const containsEach = (
	columns: readonly TextColumn[],
	terms: readonly string[],
): SQL =>
	sql`not exists (select 1 from json_each(${JSON.stringify(terms)}) term where not (${or(
		...columns.map((column) => containsFolded(fts[column], sql`term.value`)),
	)}))`;

/** Every term in at least one of its columns; undefined without a term. */
export const textCondition = (
	searches: readonly {
		columns: readonly TextColumn[];
		terms: readonly string[];
	}[],
): TextCondition | undefined => {
	if (searches.every(({ terms }) => terms.length === 0)) return undefined;
	return {
		words: searches.flatMap(({ columns, terms }) =>
			terms
				.filter(hasWord)
				.map((term) => `{${columns.join(" ")}} : ${ftsPrefixPhrase(term)}`),
		),
		scan: and(
			...searches.map(({ columns, terms }) => {
				const symbols = terms.filter((term) => !hasWord(term));
				return symbols.length > 0 ? containsEach(columns, symbols) : undefined;
			}),
		),
	};
};

/** The documents whose sender matches one of the terms; undefined without a word. */
export const senderMatch = (terms: readonly string[]): string | undefined => {
	const words = terms.filter(hasWord).map(ftsPrefixPhrase);
	return words.length > 0 ? `sender : (${words.join(" OR ")})` : undefined;
};

export const subjectContains = (term: string): SQL =>
	containsFolded(fts.subject, term);

export const fromContains = (term: string): SQL =>
	containsFolded(fts.sender, term);

// The List-Id is carried unindexed, so a List-Id term is always the folded
// substring scan. It is the narrowing half of a rule back-apply (#459).
export const listIdMatch = (term: string): SQL =>
	containsFolded(fts.listId, term);
