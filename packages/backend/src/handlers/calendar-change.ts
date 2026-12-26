import type {
	OpenCalendarChange,
	ResolveCalendarChangeInput,
} from "@remit/api-openapi-types";
import {
	eventTimeFields,
	isConnected,
	listObjectInstances,
	parseEventPart,
	planConnectedAnswer,
	prepareCalendarObject,
	shownPartOf,
	toOffsetIso,
	toUtcIso,
} from "@remit/calendar-service";
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarEventIndexItem,
	CalendarObjectItem,
	CalendarWrite,
	DeleteCalendarObjectWrite,
	PutCalendarObjectWrite,
} from "@remit/data-ports";
import { base36uuid, deriveCalendarObjectId } from "@remit/data-ports/id";
import { CalendarChangeChoice, CalendarChangeState } from "@remit/domain-enums";
import {
	type PushCalendarChange,
	pushCalendarChange,
} from "../service/calendar-change-push.js";
import type {
	CalendarChangeOperationIds,
	HandlerContext,
	OperationHandler,
} from "../types.js";
import {
	type CalendarDeps,
	type CalendarOutcome,
	calendarDepsOf,
	findWritableCalendarFor,
	isTurnedOn,
	refuseCalendar,
} from "./calendar.js";
import {
	answerRefusal,
	CALENDAR_MAX_WINDOW_DAYS,
	decidingAgain,
	locateResource,
	type ResolvedResource,
	takeBack,
	toChangeResponse,
	toEventResponse,
} from "./calendar-event.js";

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

/** The one date that a change is about, also when its event is gone. */
const changedDateOf = async (
	{ timezone }: CalendarCollectionItem,
	object: CalendarObjectItem | null,
	change: CalendarChangeItem,
): Promise<Occurrence> => {
	const part = await parseEventPart(
		await shownPartOf(change, object, timezone),
	);
	if (!part.ok) {
		throw new Error(`a stored change can't be read: ${part.error.code}`);
	}
	const { master } = part.value;
	return {
		startAt: eventTimeFields(master, timezone).start,
		summary: String(master.getFirstPropertyValue("summary") ?? ""),
	};
};

/**
 * Every change that waits for the person. One in a calendar that is off waits
 * until that is on again, and isn't in it.
 */
const listWaiting = async (
	deps: CalendarDeps,
	accountConfigId: string,
): Promise<OpenCalendarChange[]> => {
	const waiting = (
		await deps.calendarStore.repos.calendarChange.list(accountConfigId)
	).filter(({ state }) => state !== CalendarChangeState.Pending);
	if (waiting.length === 0) return [];
	const calendars = new Map<string, CalendarCollectionItem>();
	for (const calendar of await deps.calendarCollection.listByAccountConfig(
		accountConfigId,
	)) {
		if (!isConnected(calendar) || !(await isTurnedOn(deps, calendar))) continue;
		calendars.set(calendar.calendarId, calendar);
	}
	const items: OpenCalendarChange[] = [];
	for (const change of waiting) {
		const { calendarId, calendarObjectId } = change;
		const calendar = calendars.get(calendarId);
		if (!calendar) continue;
		const object = await deps.calendarObject.find(calendarId, calendarObjectId);
		const { startAt, summary } =
			(change.recurrenceId === "" &&
				object &&
				(await nextDateOf(deps, calendar, object))) ||
			(await changedDateOf(calendar, object, change));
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

/**
 * Stores the person's answer to a change that waits for them, and queues the job
 * for what goes out. It holds only for the change and the event that they saw:
 * after anything else came in, the answer is refused and changes nothing.
 *
 * When the job can't be queued, the change waits for the person again and the
 * request fails, so the same answer can be given once more.
 */
const resolveChange = async (
	deps: CalendarDeps & { newId: () => string; pushChange: PushCalendarChange },
	accountConfigId: string,
	calendarObjectId: string,
	{ changeId, keep }: ResolveCalendarChangeInput,
): Promise<CalendarOutcome<ResolvedResource | null>> => {
	const { calendarStore, calendarObject } = deps;
	const { calendarChange } = calendarStore.repos;
	const open = await calendarChange.find(accountConfigId, calendarObjectId);
	if (!open) {
		const calendars =
			await deps.calendarCollection.listByAccountConfig(accountConfigId);
		if (!(await locateResource(deps, calendars, calendarObjectId))) {
			return refuseCalendar(
				"NotFound",
				`no event ${calendarObjectId} on this account`,
			);
		}
	}
	if (
		open?.changeId !== changeId ||
		open.state === CalendarChangeState.Pending
	) {
		return refuseCalendar(
			"ChangeReplaced",
			"this change no longer waits for an answer — read the event again",
		);
	}
	const { calendarId } = open;
	const found = await findWritableCalendarFor(
		deps,
		accountConfigId,
		calendarId,
		{ alsoReadOnly: keep === CalendarChangeChoice.Theirs },
	);
	if (!found.ok) return found;
	const collection = found.value;
	const object = await calendarObject.find(calendarId, calendarObjectId);
	const planned = await planConnectedAnswer({
		collection,
		object,
		open,
		keep,
		changeId: deps.newId(),
		isThere: async (resourceName) =>
			(await calendarObject.find(
				calendarId,
				deriveCalendarObjectId(calendarId, resourceName),
			)) !== null,
	});
	if (!planned.ok) return planned;
	const { writes, sent, calendarObjectId: left } = planned.value;
	await calendarStore.commit(writes);

	if (sent) {
		const { accountId } = open;
		const { replaced, ...edit } = sent;
		await deps
			.pushChange({ ...edit.change, accountId })
			.catch(async (error) => {
				const isBack = replaced
					? await takeBack(
							deps,
							{ collection, object: null, open: null, ...edit },
							await putBack(collection, object, open, replaced),
						)
					: await takeBack(deps, { collection, object, open, ...edit });
				if (isBack) throw error;
			});
	}
	const event = left && (await calendarObject.find(calendarId, left));
	return { ok: true, value: event ? { collection, object: event } : null };
};

/** The event and its change as they were before another event took their place. */
const putBack = async (
	collection: CalendarCollectionItem,
	object: CalendarObjectItem | null,
	open: CalendarChangeItem,
	replaced: PutCalendarObjectWrite | DeleteCalendarObjectWrite,
): Promise<CalendarWrite[]> => {
	const { accountConfigId } = collection;
	const { calendarObjectId } = open;
	const asLeft: CalendarWrite = {
		kind: "RequireEvent",
		accountConfigId,
		calendarObjectId,
		object: replaced.kind === "PutObject" ? replaced.object : null,
		change: null,
	};
	const change: CalendarWrite = { kind: "PutChange", change: open };
	if (!object) return [asLeft, change];
	const event = await prepareCalendarObject(collection, {
		...object,
		accountConfigId,
	});
	if (!event.ok) {
		throw new Error(`an event that was stored is refused: ${event.error.code}`);
	}
	return [asLeft, event.value, change];
};

export const CalendarChangeOperations: Record<
	CalendarChangeOperationIds,
	OperationHandler<CalendarChangeOperationIds, "calendar">
> = {
	CalendarChangeOperations_listOpenCalendarChanges: async (
		_context,
		ctx: HandlerContext,
	) => ({
		items: await listWaiting(
			calendarDepsOf(ctx.client),
			ctx.identity.accountConfigId,
		),
	}),

	CalendarEventChangeOperations_resolveCalendarChange: async (
		context,
		ctx: HandlerContext<"calendar">,
	) => {
		const { accountConfigId } = ctx.identity;
		const { calendarObjectId } = context.request.params as {
			calendarObjectId: string;
		};
		const input = context.request.requestBody as ResolveCalendarChangeInput;
		const deps = {
			...calendarDepsOf(ctx.client),
			newId: base36uuid,
			pushChange: pushCalendarChange(ctx.client.queues.calendar),
		};
		const resolved = await decidingAgain(() =>
			resolveChange(deps, accountConfigId, calendarObjectId, input),
		);
		if (!resolved.ok) return answerRefusal(resolved.error);
		return resolved.value
			? toEventResponse(deps, resolved.value, [])
			: { statusCode: 204 };
	},
};
