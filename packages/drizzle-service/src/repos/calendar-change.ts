import type {
	CalendarChangeItem,
	ICalendarChangeRepository,
} from "@remit/data-ports";
import { CalendarChangeState } from "@remit/domain-enums";
import { and, asc, count, eq } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { calendarChangeTable } from "../schema.js";

const rowToChange = ({
	attempt,
	...row
}: typeof calendarChangeTable.$inferSelect): CalendarChangeItem => ({
	...row,
	...(attempt === null
		? {}
		: { attempt: attempt as CalendarChangeItem["attempt"] }),
});

export class CalendarChangeRepo implements ICalendarChangeRepository {
	constructor(private db: RepositoryDb) {}

	async find(
		accountConfigId: string,
		calendarObjectId: string,
	): Promise<CalendarChangeItem | null> {
		const [row] = await this.db
			.select()
			.from(calendarChangeTable)
			.where(
				and(
					eq(calendarChangeTable.accountConfigId, accountConfigId),
					eq(calendarChangeTable.calendarObjectId, calendarObjectId),
				),
			);
		return row ? rowToChange(row) : null;
	}

	async list(
		accountConfigId: string,
		accountId?: string,
	): Promise<CalendarChangeItem[]> {
		const rows = await this.db
			.select()
			.from(calendarChangeTable)
			.where(
				and(
					eq(calendarChangeTable.accountConfigId, accountConfigId),
					accountId === undefined
						? undefined
						: eq(calendarChangeTable.accountId, accountId),
				),
			)
			.orderBy(
				asc(calendarChangeTable.createdAt),
				asc(calendarChangeTable.calendarObjectId),
			);
		return rows.map(rowToChange);
	}

	async countByAccount(accountConfigId: string): Promise<Map<string, number>> {
		const rows = await this.db
			.select({ accountId: calendarChangeTable.accountId, changes: count() })
			.from(calendarChangeTable)
			.where(
				and(
					eq(calendarChangeTable.accountConfigId, accountConfigId),
					eq(calendarChangeTable.state, CalendarChangeState.Pending),
				),
			)
			.groupBy(calendarChangeTable.accountId);
		return new Map(rows.map(({ accountId, changes }) => [accountId, changes]));
	}
}
