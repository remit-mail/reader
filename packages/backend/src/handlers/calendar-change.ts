import type {
	CalendarEventChange,
	OpenCalendarChange,
} from "@remit/api-openapi-types";
import {
	eventTimeFields,
	listObjectInstances,
	parseEventPart,
	toOffsetIso,
	toUtcIso,
} from "@remit/calendar-service";
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarEventIndexItem,
	CalendarObjectItem,
} from "@remit/data-ports";
import { CalendarChangeState } from "@remit/domain-enums";
import type {
	CalendarChangeOperationIds,
	HandlerContext,
	OperationHandler,
} from "../types.js";
import { type CalendarDeps, calendarDepsOf } from "./calendar.js";
import { CALENDAR_MAX_WINDOW_DAYS } from "./calendar-event.js";

const toChangeResponse = (change: CalendarChangeItem): CalendarEventChange => ({
	changeId: change.changeId,
	recurrenceId: change.recurrenceId,
	kind: change.kind,
	state: change.state,
	reason: change.reason,
});

type Occurrence = Pick<CalendarEventIndexItem, "startAt" | "summary">;

/** The next date of an event, or its last one when it is over. */
const nextDateOf = async (
	deps: CalendarDeps,
	collection: CalendarCollectionItem,
	object: CalendarObjectItem,
): Promise<Occurrence | undefined> => {
	const now = Date.now();
	const stored = await deps.calendarEventIndex.listForObject(
		object.calendarId,
		object.calendarObjectId,
	);
	const next = stored.find(({ endAt }) => Date.parse(endAt) > now);
	if (next || object.expandedThrough === "") return next ?? stored.at(-1);
	// All stored dates of a series without an end can be over by now.
	const window = {
		from: toUtcIso(now),
		to: toUtcIso(now + CALENDAR_MAX_WINDOW_DAYS * 24 * 60 * 60 * 1000),
	};
	const [live] = await listObjectInstances(
		deps,
		collection,
		object,
		window,
		new Set(),
	);
	return live ?? stored.at(-1);
};

/** The date that a change is about, also when its event is gone. */
const changedDateOf = async (
	{ timezone }: CalendarCollectionItem,
	{ baseIcalData, icalData }: CalendarChangeItem,
): Promise<Occurrence | null> => {
	const text = baseIcalData || icalData;
	// A new event that was deleted again before the provider had it.
	if (text === "") return null;
	const part = await parseEventPart(text);
	if (!part.ok) {
		throw new Error(`a stored change can't be read: ${part.error.code}`);
	}
	const { master } = part.value;
	return {
		startAt: eventTimeFields(master, timezone).start,
		summary: String(master.getFirstPropertyValue("summary") ?? ""),
	};
};

const LISTED_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/** Every change that is on its way, and each that was put back in the last week. */
const listChanges = async (
	deps: CalendarDeps,
	accountConfigId: string,
): Promise<OpenCalendarChange[]> => {
	const since = Date.now() - LISTED_FOR_MS;
	const changes = (
		await deps.calendarStore.repos.calendarChange.list(accountConfigId)
	).filter(
		({ state, updatedAt }) =>
			state === CalendarChangeState.Pending || updatedAt > since,
	);
	if (changes.length === 0) return [];
	const calendars = new Map(
		(await deps.calendarCollection.listByAccountConfig(accountConfigId)).map(
			(calendar) => [calendar.calendarId, calendar],
		),
	);
	const items: OpenCalendarChange[] = [];
	for (const change of changes) {
		const { calendarId, calendarObjectId } = change;
		const calendar = calendars.get(calendarId);
		if (!calendar) continue;
		const object = await deps.calendarObject.find(calendarId, calendarObjectId);
		const date =
			(change.recurrenceId === "" &&
				object &&
				(await nextDateOf(deps, calendar, object))) ||
			(await changedDateOf(calendar, change));
		if (!date) continue;
		const { startAt, summary } = date;
		items.push({
			calendarObjectId,
			calendarId,
			summary,
			start: toOffsetIso(Date.parse(startAt), calendar.timezone),
			change: toChangeResponse(change),
		});
	}
	return items;
};

export const CalendarChangeOperations: Record<
	CalendarChangeOperationIds,
	OperationHandler<CalendarChangeOperationIds, "calendar">
> = {
	CalendarChangeOperations_listOpenCalendarChanges: async (
		_context,
		ctx: HandlerContext,
	) => ({
		items: await listChanges(
			calendarDepsOf(ctx.client),
			ctx.identity.accountConfigId,
		),
	}),
};
