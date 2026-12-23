import { type SQL, type SQLWrapper, sql } from "drizzle-orm";

/**
 * Where `term` first occurs in `column`, 1-based, 0 when it does not, with both
 * sides read through SQL `lower()`, which folds ASCII case only (contract C10).
 * `instr`, not `like`: Cloudflare's SQLite caps a `like` pattern at 50 bytes,
 * and `instr` reads the term as a plain string, so `%` and `_` need no escaping.
 */
export const foldedPosition = (
	column: SQLWrapper,
	term: string | SQLWrapper,
): SQL => sql`instr(lower(${column}), lower(${term}))`;

export const containsFolded = (
	column: SQLWrapper,
	term: string | SQLWrapper,
): SQL => sql`${foldedPosition(column, term)} > 0`;
