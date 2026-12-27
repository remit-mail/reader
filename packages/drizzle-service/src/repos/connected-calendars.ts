import { CalendarOvertakenError } from "@remit/data-ports/errors";
import {
	and,
	eq,
	getColumns,
	inArray,
	notExists,
	type SQL,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import type { SqliteBatchItem } from "../batch.js";
import type { RepositoryDb } from "../db.js";
import { hasInChain } from "../error.js";
import {
	calendarChangeTable,
	calendarEventIndexTable,
	calendarFeedTokenTable,
	calendarObjectTable,
	calendarTable,
	calendarTaskTable,
} from "../schema.js";

/** What a guard writes when it doesn't hold: a change without a `changeId`. */
const GUARD_FAILED = /NOT NULL constraint failed: calendar_change\.change_id/;

/** Writes nothing when the condition holds, and fails the batch otherwise. */
export const guard = (
	db: RepositoryDb,
	condition: SQL | undefined,
): SqliteBatchItem => {
	const values = Object.keys(getColumns(calendarChangeTable)).map((name) =>
		name === "changeId" ? sql`null` : sql`''`,
	);
	return db
		.insert(calendarChangeTable)
		.select(sql`select ${sql.join(values, sql`, `)} where not (${condition})`);
};

/** For the `catch` of a batch with a guard in it. */
export const throwOvertaken = (error: unknown): never => {
	throw hasInChain(error, ({ message }) => GUARD_FAILED.test(message))
		? new CalendarOvertakenError(error)
		: error;
};

/** Every row of the calendars that match, the calendars themselves last. */
export const deleteCalendars = (
	db: RepositoryDb,
	calendars: SQL | undefined,
): SqliteBatchItem[] => {
	const ids = db
		.select({ calendarId: calendarTable.calendarId })
		.from(calendarTable)
		.where(calendars);
	return [
		...[
			calendarChangeTable,
			calendarTaskTable,
			calendarEventIndexTable,
			calendarObjectTable,
			calendarFeedTokenTable,
		].map((table) => db.delete(table).where(inArray(table.calendarId, ids))),
		db.delete(calendarTable).where(calendars),
	];
};

/** Fails the batch when one of these open changes isn't in `changeIds`. */
export const requireSeenChanges = (
	db: RepositoryDb,
	changes: SQL | undefined,
	changeIds: readonly string[],
): SqliteBatchItem =>
	guard(
		db,
		notExists(
			db
				.select({ changeId: calendarChangeTable.changeId })
				.from(calendarChangeTable)
				.where(
					and(
						changes,
						sql`${calendarChangeTable.changeId} not in (select value from json_each(${JSON.stringify(changeIds)}))`,
					),
				),
		),
	);

/**
 * Takes the calendars of an account with their events and open changes. Fails
 * the batch when it has an open change that isn't in `changeIds`.
 */
export const deleteCalendarsOfAccount = (
	db: RepositoryDb,
	accountConfigId: string | SQLWrapper,
	accountId: string,
	changeIds: readonly string[],
): SqliteBatchItem[] => [
	requireSeenChanges(
		db,
		and(
			eq(calendarChangeTable.accountConfigId, accountConfigId),
			eq(calendarChangeTable.accountId, accountId),
		),
		changeIds,
	),
	...deleteCalendars(
		db,
		and(
			eq(calendarTable.accountConfigId, accountConfigId),
			eq(calendarTable.accountId, accountId),
		),
	),
];
