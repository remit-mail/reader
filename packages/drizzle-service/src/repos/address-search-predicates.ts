import { domainToASCII } from "node:url";
import type { AddressFlags } from "@remit/data-ports";
import { MACHINE_MAILBOX_NAMES } from "@remit/data-ports/machine-mailbox";
import { AddressRole, MailboxSpecialUse } from "@remit/domain-enums";
import { eq, or, type SQL, sql } from "drizzle-orm";
import { addressTable } from "../schema/i4-address.js";
import { mailboxSpecialUseTable } from "../schema/i4-mailbox.js";
import { envelopeAddressTable, messageTable } from "../schema/message-data.js";
import { containsFolded, foldedPosition } from "./contains-folded.js";

// The address search seam. A term is matched as a substring of the display name,
// the local part, the domain and the whole address, and the order it comes back
// in is decided by which of those matched and where (#704). Substring scan,
// ASCII fold (C10). Every term reaches the scan already folded by JavaScript
// (`punyVariants`), so the SQL `lower()` on it changes nothing.
//
// D1 takes 100 parameters in one statement, so only what the caller sends is
// bound. Every constant is written into the statement.

const text = (value: string): SQL => sql.raw(`'${value}'`);

const SEARCH_COLUMNS = [
	sql`${addressTable.normalizedEmail}`,
	sql`${addressTable.localPart}`,
	sql`lower(coalesce(${addressTable.displayName}, ''))`,
	sql`${addressTable.domain}`,
] as const;

/**
 * SQL `lower()` folds ASCII only, so a column read through it can never meet
 * a term folded by JavaScript: `Öz` would miss `Özcan Bakker`.
 * `normalizedCompound` is written already folded by JavaScript, on the same
 * rules as the term, so matching it raw is what keeps a name outside ASCII
 * findable. It carries no column identity — the name and the address are
 * concatenated in it — so a row reached only this way scores no rank and sorts
 * last, which is where a fallback belongs.
 */
const FOLDED_FALLBACK = sql`${addressTable.normalizedCompound}`;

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
				containsFolded(column, variant),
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
		eq(addressTable.normalizedEmail, term),
		// `domain` is stored as the envelope spelled it, so `Ischen.NL` only meets
		// a folded term through `lower()`.
		sql`lower(${addressTable.domain}) = ${term}`,
		...SEARCH_COLUMNS.map((column) => sql`${foldedPosition(column, term)} = 1`),
		...SEARCH_COLUMNS.map((column) => containsFolded(column, term)),
	];
	const arms = tiers.map(
		(condition, index) =>
			sql`when ${condition} then ${sql.raw(String(tiers.length - index))}`,
	);
	return sql<number>`case ${sql.join(arms, sql` `)} else 0 end`;
};

// `json_extract` raises on text that is not JSON, and this runs on every row in
// the account's scan — one unparseable `flags` value would take the whole
// account's autocomplete down rather than its own row.
const flagAt = (path: SQL | string): SQL<number> =>
	sql<number>`coalesce(json_extract(coalesce(nullif(${addressTable.flags}, ''), '{}'), ${path}), 0)`;

const flagValue = (name: keyof AddressFlags): SQL<number> =>
	flagAt(text(`$.${name}.value`));

export const addressFlagSet = (name: string): SQL =>
	sql`${flagAt(`$.${name}.value`)} = 1`;

/** The account's own standing for the sender: a VIP first, then one it trusts. */
export const addressPreference = (): SQL<number> =>
	sql<number>`(2 * ${flagValue("vip")} + ${flagValue("trusted")})`;

const accountHasCorresponded = (): SQL<number> =>
	sql<number>`(${addressTable.outboundCount} + ${addressTable.replyCount}
		+ ${flagValue("vip")} + ${flagValue("trusted")})`;

const accountHasFlagged = (): SQL<number> =>
	sql<number>`(${flagValue("blocked")} + ${flagValue("muted")})`;

const localPart = sql`lower(${addressTable.localPart})`;

const isMachineMailbox = sql.join(
	MACHINE_MAILBOX_NAMES.map(
		(name) => sql`instr(words, ${text(`-${name}-`)}) > 0`,
	),
	sql` or `,
);

/** The local part as the sender wrote it, without its `+tag`. */
const mailbox = sql`substr(${localPart}, 1, instr(${localPart} || '+', '+') - 1)`;

const isHexadecimal = (value: SQL): SQL =>
	sql`trim(${value}, '0123456789abcdef') = ''`;

/**
 * A hash is one run of 16 or more hexadecimal characters with both a letter and
 * a digit in it, and a UUID has its hyphens in the standard places. Any other
 * token can be a word, a date or a number somebody chose, so it proves nothing.
 */
const isHashOrUuid = sql`(length(token) >= 16
		and token glob '*[0-9]*'
		and token glob '*[a-f]*'
		and ${isHexadecimal(sql`token`)})
	or (token like '________-____-____-____-____________'
		and length(replace(token, '-', '')) = 32
		and ${isHexadecimal(sql`replace(token, '-', '')`)})`;

/**
 * An address made for one message: `reply+` and a tag, `reply-` or `reply.` with
 * a digit in the mailbox, or a hash or UUID as the tag or the whole local part.
 * Read off the local part as written, because `reply_news` is a name.
 */
const isOneOff = sql`(instr(${localPart}, 'reply+') = 1 and token <> '')
	or mailbox glob 'reply[-.]*[0-9]*'
	or ${isHashOrUuid}`;

/**
 * Whether the name alone says that nobody reads mail at the address. `words` is
 * the mailbox with every separator written as `-` and one on each end. `token`
 * is the `+tag`, or the whole local part when it carries none. The inner select
 * has no FROM, which keeps SQLite from flattening it and working these out again
 * for every name.
 */
const nobodyReads = sql`exists (
	select 1 from (
		select
			${mailbox} as mailbox,
			'-' || replace(replace(${mailbox}, '.', '-'), '_', '-') || '-' as words,
			substr(${localPart}, instr(${localPart}, '+') + 1) as token
	)
	where ${isMachineMailbox} or ${isOneOff}
)`;

/**
 * Whether mail in a Sent folder names the address as a recipient. The counters
 * only see mail sent through Remit, and this also sees mail sent from another
 * client.
 *
 * The select names no column of the address, so SQLite reads the Sent mail once
 * for a search, and only when an address needs it. A lookup for each address
 * would need an index that starts at the address, which the shared schema does
 * not have. SQLite never reorders a CROSS JOIN, so the read starts at the Sent
 * folders and never walks the other mail.
 */
const isRecipientOfSentMail = sql`${addressTable.addressId} in (
	select ${envelopeAddressTable.addressId} from ${mailboxSpecialUseTable}
	cross join ${messageTable} on ${messageTable.mailboxId} = ${mailboxSpecialUseTable.mailboxId}
	cross join ${envelopeAddressTable} on ${envelopeAddressTable.messageId} = ${messageTable.messageId}
	where ${mailboxSpecialUseTable.specialUse} = ${text(MailboxSpecialUse.Sent)}
		and ${envelopeAddressTable.addressRole} in (${text(AddressRole.To)}, ${text(AddressRole.Cc)}, ${text(AddressRole.Bcc)})
)`;

/**
 * Which addresses a list may offer. Left out are the ones met only in Junk, and
 * the ones nobody writes to: a machine's mailbox or an address made for one
 * message, unless the account has written to it. A VIP or trusted mark says
 * whose mail to show, not who to write to, so it does not bring those back.
 *
 * The term that spells an address out whole always finds it, and so does a list
 * of one flag, which holds what the person marked themselves.
 */
export const addressListable = (
	term: string | undefined,
	flag: string | undefined,
): SQL => {
	const metOutsideJunk = sql`${flagValue("junkOnly")} = 0
		or ${accountHasCorresponded()} > 0
		or ${accountHasFlagged()} > 0`;
	const writable = sql`not ${nobodyReads}
		or ${addressTable.outboundCount} + ${addressTable.replyCount} > 0
		or ${accountHasFlagged()} > 0
		or ${isRecipientOfSentMail}`;
	const shown = flag
		? sql`(${metOutsideJunk})`
		: sql`(${metOutsideJunk}) and (${writable})`;
	if (!term) return sql`(${shown})`;
	const exact = or(
		...punyVariants(term).map(
			(variant) => sql`${addressTable.normalizedEmail} = ${variant}`,
		),
	);
	return sql`((${shown}) or ${exact})`;
};

export const addressCorrespondence = (): SQL<number> =>
	sql<number>`(${addressTable.replyCount} + ${addressTable.inboundCount} + ${addressTable.outboundCount})`;

export const addressRecency = (): SQL<number> =>
	sql<number>`max(${addressTable.lastInboundAt}, ${addressTable.lastReplyAt}, coalesce(${addressTable.lastOutboundAt}, 0))`;
