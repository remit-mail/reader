import { domainToASCII } from "node:url";
import { eq, or, type SQL, sql } from "drizzle-orm";
import { addressTable } from "../schema/i4-address.js";

// The address search seam. A term is matched as a substring of the display name,
// the local part, the domain and the whole address, and the order it comes back
// in is decided by which of those matched and where (#704).

const SEARCH_COLUMNS = [
	sql`${addressTable.normalizedEmail}`,
	sql`${addressTable.localPart}`,
	sql`lower(coalesce(${addressTable.displayName}, ''))`,
	sql`${addressTable.domain}`,
] as const;

/**
 * SQL `lower()` and `like` both fold ASCII only, so a column read through them
 * can never meet a term folded by JavaScript: `Öz` would miss `Özcan Bakker`.
 * `normalizedCompound` is written already folded by JavaScript, on the same
 * rules as the term, so matching it raw is what keeps a name outside ASCII
 * findable. It carries no column identity — the name and the address are
 * concatenated in it — so a row reached only this way scores no rank and sorts
 * last, which is where a fallback belongs.
 */
const FOLDED_FALLBACK = sql`${addressTable.normalizedCompound}`;

/**
 * `instr` rather than `like`: Cloudflare's SQLite (Durable Objects and D1)
 * refuses a `like` pattern over 50 bytes, so `%term%` fails for any term past
 * 48 bytes, a full address with a long local part among them, and the search
 * answered 500. `instr` takes the term as a plain string with no pattern and
 * no wildcard to escape, and folds ASCII the way `like` did.
 */
const contains = (column: SQL, term: string): SQL =>
	sql`instr(lower(${column}), ${term.toLowerCase()}) > 0`;

const startsWith = (column: SQL, term: string): SQL =>
	sql`instr(lower(${column}), ${term.toLowerCase()}) = 1`;

/**
 * The envelope delivers internationalized domains in punycode, so every column
 * holds `xn--bcher-kva.de` even though the reader types `bücher.de` (#905). A
 * term that names a domain is converted the same way, label by label, and both
 * spellings are searched. Only a whole label converts to what the row holds:
 * `bücher` becomes `xn--bcher-kva`, but half of it, `büche`, becomes
 * `xn--bche-0ra`, which prefixes nothing. Only a term carrying a `.` or an `@`
 * is folded at all, so a name like `Özcan` does not pay for a second spelling
 * in every predicate. The address is rebuilt around the converted domain, so
 * the whole address the reader typed still meets the row it names.
 *
 * The other direction is out of scope: sync writes `addr.host` as the envelope
 * spelled it, so an SMTPUTF8 delivery can store a domain in unicode that a
 * punycode term then misses. #905 covers the punycode rows only.
 */
const punyVariants = (term: string): string[] => {
	const folded = term.toLowerCase();
	if (!/[.@]/.test(folded)) return [folded];
	const at = folded.indexOf("@");
	const local = at === -1 ? "" : folded.slice(0, at);
	const domain = at === -1 ? folded : folded.slice(at + 1);
	if (!/[^\p{ASCII}]/u.test(domain)) return [folded];
	const ascii = domainToASCII(domain);
	if (!ascii) return [folded];
	return [folded, local ? `${local}@${ascii}` : ascii];
};

export const addressSearchMatch = (term: string): SQL => {
	const variants = punyVariants(term);
	const matched = or(
		...variants.flatMap((variant) => {
			return [...SEARCH_COLUMNS, FOLDED_FALLBACK].map((column) =>
				contains(column, variant),
			);
		}),
	);
	if (matched === undefined) throw new Error("no address column to search");
	return matched;
};

/**
 * Where the term hit, as one number, highest tier first. The address the term
 * spells out ranks above every prefix of it: a display name is free text the
 * sender picks, and a domain somebody else registered is a prefix away from the
 * address the reader typed, so neither may take the suggestion slot from the
 * address that matches whole. A term that spells out a domain whole ranks next,
 * so `ischen.nl` reaches the domain it names before `ischen.nl.co`, which only
 * starts with it (#829). Below that, a match at the start of a column outranks
 * one in the middle, and within each the whole address, the local part and the
 * display name outrank the domain they share. A mid-string match still comes
 * back — this only decides the order.
 */
export const addressMatchRank = (term: string | undefined): SQL<number> => {
	// Not the bare literal `0`: SQLite reads an integer literal in ORDER BY as a
	// column index and rejects it as out of range.
	if (!term) return sql<number>`cast(0 as integer)`;
	// The best rank across every spelling of the term: whichever form the row
	// was stored under decides where it sorts. With one argument `max()` is an
	// aggregate, so it is only used when there is more than one spelling.
	const ranks = punyVariants(term).map(rankOneTerm);
	if (ranks.length === 1) return ranks[0];
	return sql<number>`max(${sql.join(ranks, sql`, `)})`;
};

const rankOneTerm = (term: string): SQL<number> => {
	const tiers = [
		eq(addressTable.normalizedEmail, term.toLowerCase()),
		// `domain` is stored as the envelope spelled it, so `Ischen.NL` only meets
		// a folded term through `lower()`; `like` folds ASCII on its own.
		sql`lower(${addressTable.domain}) = ${term.toLowerCase()}`,
		...SEARCH_COLUMNS.map((column) => startsWith(column, term)),
		...SEARCH_COLUMNS.map((column) => contains(column, term)),
	];
	const arms = tiers.map(
		(condition, index) => sql`when ${condition} then ${tiers.length - index}`,
	);
	return sql<number>`case ${sql.join(arms, sql` `)} else 0 end`;
};

// `json_extract` raises on text that is not JSON, and this runs on every row in
// the account's scan — one unparseable `flags` value would take the whole
// account's autocomplete down rather than its own row.
const flagValue = (name: string): SQL<number> =>
	sql<number>`coalesce(json_extract(coalesce(nullif(${addressTable.flags}, ''), '{}'), ${`$.${name}.value`}), 0)`;

export const addressFlagSet = (name: string): SQL =>
	sql`${flagValue(name)} = 1`;

/** The account's own standing for the sender: a VIP first, then one it trusts. */
export const addressPreference = (): SQL<number> =>
	sql<number>`(2 * ${flagValue("vip")} + ${flagValue("trusted")})`;

const accountHasCorresponded = (): SQL<number> =>
	sql<number>`(${addressTable.outboundCount} + ${addressTable.replyCount}
		+ ${flagValue("vip")} + ${flagValue("trusted")})`;

const accountHasFlagged = (): SQL<number> =>
	sql<number>`(${flagValue("blocked")} + ${flagValue("muted")})`;

export const addressListable = (term: string | undefined): SQL => {
	const shown = sql`${flagValue("junkOnly")} = 0
		or ${accountHasCorresponded()} > 0
		or ${accountHasFlagged()} > 0`;
	if (!term) return sql`(${shown})`;
	const exact = or(
		...punyVariants(term).map(
			(variant) =>
				sql`${addressTable.normalizedEmail} = ${variant.toLowerCase()}`,
		),
	);
	return sql`(${shown} or ${exact})`;
};

export const addressCorrespondence = (): SQL<number> =>
	sql<number>`(${addressTable.replyCount} + ${addressTable.inboundCount} + ${addressTable.outboundCount})`;

export const addressRecency = (): SQL<number> =>
	sql<number>`max(${addressTable.lastInboundAt}, ${addressTable.lastReplyAt}, coalesce(${addressTable.lastOutboundAt}, 0))`;
