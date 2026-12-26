import type { JunkRoleMailboxes } from "@remit/data-ports/folder-role";
import type { SqliteValue } from "../sqlite.js";
import type { SqliteRepairClient } from "./client.js";

export type JunkOnlyRepairMode = "check" | "repair";

export interface JunkOnlyReport {
	readonly mode: JunkOnlyRepairMode;
	readonly withholdable: number;
	readonly withheld: number;
	readonly restorable: number;
	readonly restored: number;
}

/** A statement or fragment with the values its `?` placeholders take, in order. */
export interface BoundSql {
	readonly sql: string;
	readonly params: readonly SqliteValue[];
}

export const JUNK_ONLY_FLAG = "junkOnly";

const STORED_FLAGS = "coalesce(nullif(address.flags, ''), '{}')";

const flagIsSet = (name: string): string =>
	`coalesce(json_extract(${STORED_FLAGS}, '$.${name}.value'), 0) = 1`;

const MATCHES_NOTHING: BoundSql = { sql: "0 = 1", params: [] };

/**
 * Whether the message sits in one of these mailboxes. An empty list is
 * false — no mailbox holds the role, so no message is in one. That reading is
 * right for Trash and wrong for Junk, which is why an unresolvable Junk folder
 * is handled before this is ever reached.
 *
 * The list is one parameter, because it grows with the accounts and Cloudflare
 * takes at most 100 parameters in a statement.
 */
const inMailboxes = (mailboxIds: readonly string[]): BoundSql => ({
	sql: "(message.mailbox_id IN (SELECT value FROM json_each(?)))",
	params: [JSON.stringify(mailboxIds)],
});

const sightingWhere = (extra: string): string => `exists (
	SELECT 1 FROM envelope_address
	JOIN message ON message.message_id = envelope_address.message_id
	WHERE envelope_address.address_id = address.address_id${extra}
)`;

/**
 * Whether the message that just moved is itself on live mail. That answers for
 * every address it names, so none of their other mail is read. A sweep has no
 * such message.
 */
const movedToLiveMail = (
	roles: JunkRoleMailboxes,
	messageId: string | undefined,
): BoundSql => {
	if (messageId === undefined) return MATCHES_NOTHING;
	const inJunk = inMailboxes(roles.junkMailboxIds);
	const inTrash = inMailboxes(roles.trashMailboxIds);
	return {
		sql: `EXISTS (
	SELECT 1 FROM message
	WHERE message.message_id = ? AND NOT ${inJunk.sql} AND NOT ${inTrash.sql}
)`,
		params: [messageId, ...inJunk.params, ...inTrash.params],
	};
};

/** The addresses the moved message names, or every address for a sweep. */
const namedBy = (messageId: string | undefined): BoundSql =>
	messageId === undefined
		? { sql: "", params: [] }
		: {
				sql: ` AND address.address_id IN (
		SELECT address_id FROM envelope_address WHERE message_id = ?
	)`,
				params: [messageId],
			};

const ACCOUNT_HAS_CORRESPONDED = `(
	address.outbound_count > 0
	OR address.reply_count > 0
	OR ${flagIsSet("vip")}
	OR ${flagIsSet("trusted")}
)`;

/**
 * No account in scope has a Junk folder, so nothing is known about any
 * sighting: the mark cannot be earned. Silence is not the same as "every
 * message is live mail" — read that way, one move would restore every address
 * the sweep had withheld.
 *
 * Live mail is looked for before Junk. Most addresses are on live mail, so that
 * look ends at one of their first mails, and few of them were ever in Junk.
 */
const withholdable = (
	roles: JunkRoleMailboxes,
	messageId?: string,
): BoundSql => {
	if (roles.junkMailboxIds.length === 0) return MATCHES_NOTHING;
	const inJunk = inMailboxes(roles.junkMailboxIds);
	const inTrash = inMailboxes(roles.trashMailboxIds);
	const moved = movedToLiveMail(roles, messageId);
	return {
		sql: `NOT ${flagIsSet(JUNK_ONLY_FLAG)}
	AND NOT ${ACCOUNT_HAS_CORRESPONDED}
	AND NOT ${moved.sql}
	AND NOT ${sightingWhere(` AND NOT ${inJunk.sql} AND NOT ${inTrash.sql}`)}
	AND ${sightingWhere(` AND ${inJunk.sql}`)}`,
		params: [
			...moved.params,
			...inJunk.params,
			...inTrash.params,
			...inJunk.params,
		],
	};
};

/**
 * The same silence lifts no mark either — "stands on live mail" is
 * unanswerable without knowing which folder is Junk. Standing the account
 * gave the address itself still lifts it: that evidence needs no folder.
 */
const restorable = (roles: JunkRoleMailboxes, messageId?: string): BoundSql => {
	if (roles.junkMailboxIds.length === 0) {
		return {
			sql: `${flagIsSet(JUNK_ONLY_FLAG)}
	AND ${ACCOUNT_HAS_CORRESPONDED}`,
			params: [],
		};
	}
	const inJunk = inMailboxes(roles.junkMailboxIds);
	const inTrash = inMailboxes(roles.trashMailboxIds);
	const moved = movedToLiveMail(roles, messageId);
	return {
		sql: `${flagIsSet(JUNK_ONLY_FLAG)}
	AND (${ACCOUNT_HAS_CORRESPONDED}
		OR ${moved.sql}
		OR ${sightingWhere(` AND NOT ${inJunk.sql} AND NOT ${inTrash.sql}`)})`,
		params: [...moved.params, ...inJunk.params, ...inTrash.params],
	};
};

export const withholdSql = (
	roles: JunkRoleMailboxes,
	now: number,
	setBy: string,
	messageId?: string,
): BoundSql => {
	const predicate = withholdable(roles, messageId);
	const scope = namedBy(messageId);
	return {
		sql: `UPDATE address
	 SET flags = json_set(${STORED_FLAGS}, '$.${JUNK_ONLY_FLAG}',
		   json_object('value', json('true'), 'setAt', CAST(? AS INTEGER), 'setBy', ?)),
		 updated_at = ?
	 WHERE ${predicate.sql}${scope.sql}`,
		params: [now, setBy, now, ...predicate.params, ...scope.params],
	};
};

export const restoreSql = (
	roles: JunkRoleMailboxes,
	now: number,
	messageId?: string,
): BoundSql => {
	const predicate = restorable(roles, messageId);
	const scope = namedBy(messageId);
	return {
		sql: `UPDATE address
	 SET flags = json_remove(${STORED_FLAGS}, '$.${JUNK_ONLY_FLAG}'), updated_at = ?
	 WHERE ${predicate.sql}${scope.sql}`,
		params: [now, ...predicate.params, ...scope.params],
	};
};

const REPAIR_SET_BY = "junk-only-repair";

const countWhere = async (
	client: SqliteRepairClient,
	predicate: BoundSql,
): Promise<number> => {
	const [row] = (await client.all(
		`SELECT count(*) AS row_count FROM address WHERE ${predicate.sql}`,
		predicate.params,
	)) as { row_count: number }[];
	return row?.row_count ?? 0;
};

export const sweepJunkOnlyAddresses = async (
	client: SqliteRepairClient,
	mode: JunkOnlyRepairMode,
	roles: JunkRoleMailboxes,
	now: number = Date.now(),
): Promise<JunkOnlyReport> => {
	const withholdableCount = await countWhere(client, withholdable(roles));
	const restorableCount = await countWhere(client, restorable(roles));

	if (mode === "check") {
		return {
			mode,
			withholdable: withholdableCount,
			withheld: 0,
			restorable: restorableCount,
			restored: 0,
		};
	}

	const withhold = withholdSql(roles, now, REPAIR_SET_BY);
	const withheld =
		withholdableCount === 0
			? 0
			: await client.run(withhold.sql, withhold.params);

	const restore = restoreSql(roles, now);
	const restored =
		restorableCount === 0 ? 0 : await client.run(restore.sql, restore.params);

	return {
		mode,
		withholdable: withholdableCount,
		withheld,
		restorable: restorableCount,
		restored,
	};
};

export const formatJunkOnlyReport = (report: JunkOnlyReport): string[] => {
	if (report.withholdable === 0 && report.restorable === 0) {
		return ["no address stands only on mail in Junk"];
	}
	const lines: string[] = [];
	if (report.withholdable > 0) {
		lines.push(
			report.mode === "check"
				? `${report.withholdable} address(es) stand only on mail in Junk, would be withheld from autocomplete`
				: `${report.withheld} of ${report.withholdable} address(es) standing only on mail in Junk withheld from autocomplete`,
		);
	}
	if (report.restorable > 0) {
		lines.push(
			report.mode === "check"
				? `${report.restorable} withheld address(es) now stand on live mail, would be restored`
				: `${report.restored} of ${report.restorable} withheld address(es) restored to autocomplete`,
		);
	}
	return lines;
};
