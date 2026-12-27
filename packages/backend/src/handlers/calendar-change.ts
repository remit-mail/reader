import type { OpenCalendarChange } from "@remit/api-openapi-types";
import { describeChange } from "@remit/calendar-service";
import type {
	CalendarChangeOperationIds,
	HandlerContext,
	OperationHandler,
} from "../types.js";

export const CalendarChangeOperations: Record<
	CalendarChangeOperationIds,
	OperationHandler<CalendarChangeOperationIds>
> = {
	CalendarChangeOperations_listOpenCalendarChanges: async (
		_context,
		{ client, identity: { accountConfigId } }: HandlerContext,
	) => {
		const [changes, calendars] = await Promise.all([
			client.calendarStore.repos.calendarChange.list(accountConfigId),
			client.calendarCollection.listByAccountConfig(accountConfigId),
		]);
		const zones = new Map(
			calendars.map(({ calendarId, timezone }) => [calendarId, timezone]),
		);
		const items = await Promise.all(
			changes.map(async (change): Promise<OpenCalendarChange> => {
				const timezone = zones.get(change.calendarId) ?? "";
				const { calendarObjectId, calendarId, kind, state, reason, updatedAt } =
					change;
				return {
					calendarObjectId,
					calendarId,
					kind,
					state,
					...(await describeChange(change, timezone)),
					reason,
					updatedAt,
				};
			}),
		);
		return { items };
	},
};
