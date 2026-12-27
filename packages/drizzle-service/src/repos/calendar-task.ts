import type {
	CalendarTaskItem,
	ICalendarTaskRepository,
	PutCalendarTaskInput,
} from "@remit/data-ports";
import { CalendarOvertakenError } from "@remit/data-ports/errors";
import { deriveCalendarTaskId } from "@remit/data-ports/id";
import { and, asc, eq, gte, lt } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { calendarTaskTable } from "../schema.js";
import { insertWhere } from "./sighted-mail.js";
import { calendarExists } from "./still-there.js";

type DB = RepositoryDb;

const rowToTask = (
	row: typeof calendarTaskTable.$inferSelect,
): CalendarTaskItem => ({
	calendarTaskId: row.calendarTaskId,
	calendarId: row.calendarId,
	resourceName: row.resourceName,
	icalUid: row.icalUid,
	icalData: row.icalData,
	etag: row.etag,
	summary: row.summary,
	description: row.description,
	due: row.due,
	dueAt: row.dueAt,
	allDay: row.allDay,
	completed: row.completed,
	createdAt: row.createdAt,
	updatedAt: row.updatedAt,
});

const isAsRead = ({ calendarTaskId, etag }: CalendarTaskItem) =>
	and(
		eq(calendarTaskTable.calendarTaskId, calendarTaskId),
		eq(calendarTaskTable.etag, etag),
	);

export class CalendarTaskRepo implements ICalendarTaskRepository {
	constructor(private db: DB) {}

	async create(input: PutCalendarTaskInput): Promise<CalendarTaskItem> {
		const now = Date.now();
		const calendarTaskId = deriveCalendarTaskId(
			input.calendarId,
			input.resourceName,
		);
		const [row] = await insertWhere(
			this.db,
			calendarTaskTable,
			[{ ...input, calendarTaskId, createdAt: now, updatedAt: now }],
			calendarExists(this.db, input.calendarId),
		)
			.onConflictDoNothing({ target: calendarTaskTable.calendarTaskId })
			.returning();
		if (!row) throw new CalendarOvertakenError();
		return rowToTask(row);
	}

	async replace(
		read: CalendarTaskItem,
		input: PutCalendarTaskInput,
	): Promise<CalendarTaskItem> {
		const [row] = await this.db
			.update(calendarTaskTable)
			.set({ ...input, updatedAt: Date.now() })
			.where(isAsRead(read))
			.returning();
		if (!row) throw new CalendarOvertakenError();
		return rowToTask(row);
	}

	async find(
		calendarId: string,
		calendarTaskId: string,
	): Promise<CalendarTaskItem | null> {
		const [row] = await this.db
			.select()
			.from(calendarTaskTable)
			.where(
				and(
					eq(calendarTaskTable.calendarId, calendarId),
					eq(calendarTaskTable.calendarTaskId, calendarTaskId),
				),
			);
		return row ? rowToTask(row) : null;
	}

	async delete(read: CalendarTaskItem): Promise<void> {
		const [row] = await this.db
			.delete(calendarTaskTable)
			.where(isAsRead(read))
			.returning();
		if (!row) throw new CalendarOvertakenError();
	}

	async listByDueRange(
		calendarId: string,
		fromAt: string,
		toAt: string,
	): Promise<CalendarTaskItem[]> {
		const rows = await this.db
			.select()
			.from(calendarTaskTable)
			.where(
				and(
					eq(calendarTaskTable.calendarId, calendarId),
					gte(calendarTaskTable.dueAt, fromAt),
					lt(calendarTaskTable.dueAt, toAt),
				),
			)
			.orderBy(asc(calendarTaskTable.dueAt));
		return rows.map(rowToTask);
	}

	async deleteByCalendar(calendarId: string): Promise<void> {
		await this.db
			.delete(calendarTaskTable)
			.where(eq(calendarTaskTable.calendarId, calendarId));
	}
}
