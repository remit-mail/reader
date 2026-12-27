import { CalendarOvertakenError } from "@remit/data-ports/errors";
import {
	and,
	eq,
	getColumns,
	inArray,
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

/** Takes the calendars of an account with their events and changes. */
export const deleteCalendarsOfAccount = (
	db: RepositoryDb,
	accountConfigId: string | SQLWrapper,
	accountId: string,
): SqliteBatchItem[] =>
	deleteCalendars(
		db,
		and(
			eq(calendarTable.accountConfigId, accountConfigId),
			eq(calendarTable.accountId, accountId),
		),
	);
