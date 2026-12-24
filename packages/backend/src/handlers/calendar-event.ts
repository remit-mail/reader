import { randomUUID } from "node:crypto";
import type {
	CalendarEventChange,
	CalendarEventInstance,
	CalendarEventResponse,
	CalendarFreeBusySpan,
	CalendarInviteAnswer,
	CalendarSchedulingSend,
	CreateCalendarEventInput,
	UpdateCalendarEventInput,
} from "@remit/api-openapi-types";
import {
	applyGuestList,
	applyScopedDelete,
	applyScopedUpdate,
	attendeesOf,
	buildEventCalendar,
	buildSchedulingMessage,
	type CalendarEventFields,
	type CalendarInstance,
	type CalendarWindow,
	type ConnectedUndo,
	calendarAsAccount,
	countAttendees,
	deleteCalendarObjectWrite,
	type EventSchedulingUpdate,
	followingUidOf,
	isConnected,
	listBusySpans,
	listCalendarInstances,
	listObjectInstances,
	OFFSET_BEARING,
	organizedElsewhere,
	organizerOf,
	type ParsedCalendar,
	parseCalendar,
	participationOf,
	planConnectedEdit,
	planConnectedUndo,
	planCreateSends,
	planDeleteSends,
	planEventCreate,
	planEventUpdate,
	planUpdateSends,
	prepareCalendarObject,
	type RecurrenceScopeValue,
	readWrittenObject,
	type SchedulingSends,
	type ScopedWrite,
	SUGGESTION_STATE_OF_ANSWER,
	schedulingBody,
	schedulingSubject,
	selfAddressSet,
	selfIn,
	shapeScheduledUpdate,
	toOffsetIso,
	toUtcIso,
} from "@remit/calendar-service";
import type {
	AccountItem,
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	CreateOutboxSchedulingPartInput,
	DeleteCalendarObjectWrite,
	OutboxMessageItem,
	PutCalendarObjectWrite,
} from "@remit/data-ports";
import { CalendarOvertakenError } from "@remit/data-ports/errors";
import { base36uuid } from "@remit/data-ports/id";
import {
	CalendarChangeKind,
	CalendarComponentSet,
	RecurrenceScope,
} from "@remit/domain-enums";
import type { CreateDraftInput } from "@remit/mailbox-service";
import {
	type PushCalendarChange,
	pushCalendarChange,
} from "../service/calendar-change-push.js";
import type {
	CalendarEventDetailOperationIds,
	CalendarEventOperationIds,
	CalendarFreeBusyOperationIds,
	HandlerContext,
	OperationHandler,
} from "../types.js";
import {
	badRequest,
	type CalendarDeps,
	type CalendarOutcome,
	calendarDepsOf,
	conflict,
	findCalendarFor,
	findWritableCalendarFor,
	listCalendarsFor,
	notFound,
	preconditionFailed,
	refuseCalendar,
} from "./calendar.js";
import { chosenInvitationSender } from "./user-settings.js";

/**
 * The widest window a single read may ask for. A year covers every view the
 * client has — a year grid is the coarsest — and keeps one request from asking
 * the server to expand a decade of a daily series.
 */
export const CALENDAR_MAX_WINDOW_DAYS = 366;

const MAX_WINDOW_MS = CALENDAR_MAX_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/** Queues one scheduling message with its part; a failed enqueue answers with the failed row. */
export type QueueScheduled = (
	input: CreateDraftInput,
	part: CreateOutboxSchedulingPartInput,
) => Promise<OutboxMessageItem>;

/**
 * What an event write needs beyond the reads: ids, a clock, the outbox, and the
 * queue of what goes to the provider of a connected calendar.
 */
export interface CalendarEventDeps extends CalendarDeps {
	newId: () => string;
	now: () => Date;
	queueScheduled: QueueScheduled;
	pushChange: PushCalendarChange;
}

export const calendarEventDepsOf = (
	deps: CalendarDeps,
	queueScheduled: QueueScheduled,
	pushChange: PushCalendarChange,
): CalendarEventDeps => ({
	...deps,
	newId: base36uuid,
	now: () => new Date(),
	queueScheduled,
	pushChange,
});

/**
 * Reads the window a listing asked for.
 *
 * Both ends must carry an offset, because a window with no offset names no
 * span of time — and a client whose `from` was read an hour out gets an
 * apparently empty morning rather than an error.
 */
export const readWindow = (
	from: unknown,
	to: unknown,
): CalendarOutcome<CalendarWindow> => {
	if (typeof from !== "string" || typeof to !== "string") {
		return refuseCalendar(
			"InvalidWindow",
			"a listing needs both `from` and `to`",
		);
	}
	const fromMs = Date.parse(from);
	const toMs = Date.parse(to);
	if (
		Number.isNaN(fromMs) ||
		Number.isNaN(toMs) ||
		!OFFSET_BEARING.test(from) ||
		!OFFSET_BEARING.test(to)
	) {
		return refuseCalendar(
			"InvalidWindow",
			"`from` and `to` must be ISO 8601 date-times with a zone offset",
		);
	}
	if (toMs <= fromMs) {
		return refuseCalendar("InvalidWindow", "`to` must come after `from`");
	}
	if (toMs - fromMs > MAX_WINDOW_MS) {
		return refuseCalendar(
			"InvalidWindow",
			`a window may cover at most ${CALENDAR_MAX_WINDOW_DAYS} days`,
		);
	}
	return { ok: true, value: { from: toUtcIso(fromMs), to: toUtcIso(toMs) } };
};

/**
 * The collections a listing covers, defaulting to every one the caller holds
 * of the component set asked for.
 */
export const collectionsForListing = async (
	deps: CalendarDeps,
	accountConfigId: string,
	calendarIds: string[],
	componentSet: CalendarCollectionItem["componentSet"] = CalendarComponentSet.VeventOnly,
): Promise<CalendarOutcome<CalendarCollectionItem[]>> => {
	const held = await listCalendarsFor(deps, accountConfigId);
	if (calendarIds.length === 0) {
		return {
			ok: true,
			value: held.filter(
				(collection) => collection.componentSet === componentSet,
			),
		};
	}

	const selected = held.filter((collection) =>
		calendarIds.includes(collection.calendarId),
	);
	const missing = calendarIds.find(
		(calendarId) =>
			!held.some((collection) => collection.calendarId === calendarId),
	);
	if (missing) {
		return refuseCalendar("NotFound", `no calendar ${missing} on this account`);
	}
	return { ok: true, value: selected };
};

type Organizer = Pick<AccountItem, "accountId" | "email" | "syncedServices">;

/** The account config's accounts: who the reader is, and who can send. */
const accountsOf = (
	deps: CalendarDeps,
	accountConfigId: string,
): Promise<AccountItem[]> =>
	deps.accounts.listAllByAccountConfig(accountConfigId);

/** Who can organize an event in this calendar and answer one. */
const organizersIn = async (
	deps: CalendarDeps,
	accountConfigId: string,
	collection: CalendarCollectionItem,
): Promise<{
	accounts: Organizer[];
	chosenSender: string | undefined;
}> =>
	isConnected(collection)
		? { accounts: [calendarAsAccount(collection)], chosenSender: undefined }
		: {
				accounts: await accountsOf(deps, accountConfigId),
				chosenSender: await chosenInvitationSender(
					deps.accountSetting,
					accountConfigId,
				),
			};

const selfOf = (accounts: readonly AccountItem[]): ReadonlySet<string> =>
	selfAddressSet(accounts.map((account) => account.email));

/** An open change as the API returns it, without what the person's version holds. */
const toChangeResponse = (
	change: CalendarChangeItem,
): Omit<CalendarEventChange, "icalData"> => ({
	changeId: change.changeId,
	recurrenceId: change.recurrenceId,
	kind: change.kind,
	state: change.state,
	atProvider: change.baseIcalData !== "",
	reason: change.reason,
});

/** The open changes of these collections, by their event. */
const openChangesOf = async (
	deps: CalendarDeps,
	accountConfigId: string,
	collections: CalendarCollectionItem[],
): Promise<Map<string, CalendarChangeItem>> => {
	if (!collections.some(isConnected)) return new Map();
	const changes =
		await deps.calendarStore.repos.calendarChange.list(accountConfigId);
	return new Map(changes.map((change) => [change.calendarObjectId, change]));
};

/** The open change that touches this occurrence. One of a whole series touches all. */
const changeOf = (
	{ calendarObjectId, recurrenceId }: CalendarInstance,
	changes: ReadonlyMap<string, CalendarChangeItem>,
): CalendarChangeItem | undefined => {
	const change = changes.get(calendarObjectId);
	return change?.recurrenceId === "" || change?.recurrenceId === recurrenceId
		? change
		: undefined;
};

const toInstanceResponse = (
	instance: CalendarInstance,
	change: CalendarChangeItem | undefined,
): CalendarEventInstance => ({
	calendarId: instance.calendarId,
	calendarObjectId: instance.calendarObjectId,
	recurrenceId: instance.recurrenceId,
	icalUid: instance.icalUid,
	summary: instance.summary,
	start: instance.start,
	end: instance.end,
	allDay: instance.allDay,
	status: instance.status,
	transparency: instance.transparency,
	zoneCertainty: instance.zoneCertainty,
	etag: instance.etag,
	hasRecurrence: instance.hasRecurrence,
	participation: instance.participation,
	...(instance.organizedElsewhere && { organizedElsewhere: true }),
	...(change && { change: toChangeResponse(change) }),
});

const parsedOrThrow = async (
	object: Pick<CalendarObjectItem, "calendarObjectId" | "icalData">,
): Promise<ParsedCalendar> => {
	const parsed = await parseCalendar(object.icalData);
	if (!parsed.ok) {
		throw new Error(
			`stored calendar object ${object.calendarObjectId} no longer parses: ${parsed.error.message}`,
		);
	}
	return parsed.value;
};

/** The scheduling messages about an event still in the outbox. */
const pendingSends = async (
	deps: CalendarDeps,
	accountConfigId: string,
	calendarObjectId: string,
): Promise<CalendarSchedulingSend[]> => {
	const parts = await deps.outboxSchedulingPart.listByCalendarObject(
		accountConfigId,
		calendarObjectId,
	);
	if (parts.length === 0) return [];
	const rows = await deps.outboxMessage.get(
		accountConfigId,
		parts.map((part) => part.outboxMessageId),
	);
	const byId = new Map(rows.map((row) => [row.outboxMessageId, row]));
	return parts.flatMap((part) => {
		const row = byId.get(part.outboxMessageId);
		return row
			? [
					{
						email: part.recipient,
						outboxMessageId: row.outboxMessageId,
						method: part.method as CalendarSchedulingSend["method"],
						status: row.status,
					},
				]
			: [];
	});
};

/**
 * An event as the API returns it: the stored row, plus the guest list read
 * from its bytes, the reader's own place on it, and what the provider of a
 * connected calendar still has to get.
 */
const toEventResponse = async (
	deps: CalendarDeps,
	{ collection, object }: ResolvedResource,
	sends: CalendarSchedulingSend[],
): Promise<CalendarEventResponse> => {
	const { accountConfigId } = collection;
	const parsed = await parsedOrThrow(object);
	const { master } = parsed;
	const attendees = attendeesOf(master);
	const self = selfOf(await accountsOf(deps, accountConfigId));
	const change = isConnected(collection)
		? await deps.calendarStore.repos.calendarChange.find(
				accountConfigId,
				object.calendarObjectId,
			)
		: null;
	return {
		calendarObjectId: object.calendarObjectId,
		calendarId: object.calendarId,
		resourceName: object.resourceName,
		icalUid: object.icalUid,
		icalData: object.icalData,
		etag: object.etag,
		sequence: object.sequence,
		syncSequence: object.syncSequence,
		summary: object.summary,
		dtStart: object.dtStart,
		dtEnd: object.dtEnd,
		allDay: object.allDay,
		zoneCertainty: object.zoneCertainty,
		status: object.status,
		transparency: object.transparency,
		hasRecurrence: object.hasRecurrence,
		expandedThrough: object.expandedThrough,
		createdAt: object.createdAt,
		updatedAt: object.updatedAt,
		participation: participationOf(master, selfIn(collection, self)),
		organizer: organizerOf(master),
		attendees,
		attendeeCounts: countAttendees(attendees),
		sends,
		...(organizedElsewhere(collection, parsed) && { organizedElsewhere: true }),
		...(change && { change: toChangeResponse(change) }),
	};
};

const eventFieldsOf = (
	input: CreateCalendarEventInput,
): CalendarEventFields => ({
	summary: input.summary,
	description: input.description ?? "",
	location: input.location ?? "",
	start: input.start,
	end: input.end,
	allDay: input.allDay ?? false,
	timeZone: input.timeZone ?? "",
	status: input.status ?? "Confirmed",
	transparency: input.transparency ?? "Opaque",
	recurrenceRule: input.recurrenceRule ?? "",
});

/**
 * Reduce a PATCH body to the event fields an update may set, preserving
 * absence: a body carrying only `summary` yields only `summary`, and the
 * resource's times are then left exactly as they were.
 */
export const pickEventUpdate = (
	body: Partial<UpdateCalendarEventInput>,
): Partial<CalendarEventFields> => {
	const patch: Partial<CalendarEventFields> = {};
	const fields = [
		"summary",
		"description",
		"location",
		"start",
		"end",
		"allDay",
		"timeZone",
		"status",
		"transparency",
		"recurrenceRule",
	] as const;
	for (const field of fields) {
		if (!Object.hasOwn(body, field)) continue;
		Object.assign(patch, { [field]: body[field] });
	}
	return patch;
};

export const pickSchedulingUpdate = (
	body: Partial<UpdateCalendarEventInput>,
): EventSchedulingUpdate => ({
	...(body.attendees !== undefined && { attendees: body.attendees }),
	...(body.organizerAccountId !== undefined && {
		organizerAccountId: body.organizerAccountId,
	}),
	...(body.answer !== undefined && { answer: body.answer }),
});

/**
 * Whether an `If-Match` header lets the write through.
 *
 * No header is no precondition, which is what HTTP says and what a first-party
 * client that just read the resource wants. `*` matches any existing resource.
 * Quotes and a weak-validator prefix are transport spelling and are stripped
 * before comparing, because the stored tag carries neither.
 */
export const etagMatches = (
	ifMatch: string | undefined,
	etag: string,
): boolean => {
	if (ifMatch === undefined || ifMatch === "") return true;
	return ifMatch
		.split(",")
		.map((candidate) => candidate.trim().replace(/^W\//, "").replace(/"/g, ""))
		.some((candidate) => candidate === "*" || candidate === etag);
};

/**
 * An absent scope means the whole series, which is what a client editing an
 * event that does not recur sends. A scope that is present but not one of the
 * three is refused rather than read as `All`: the widest, most destructive
 * reading is the worst possible answer to a typo.
 */
export const readScope = (
	value: unknown,
): CalendarOutcome<RecurrenceScopeValue> => {
	if (value === undefined || value === "") {
		return { ok: true, value: RecurrenceScope.All };
	}
	if (
		value === RecurrenceScope.This ||
		value === RecurrenceScope.Following ||
		value === RecurrenceScope.All
	) {
		return { ok: true, value };
	}
	return refuseCalendar(
		"InvalidScope",
		`scope must be one of This, Following or All, and this request sent "${String(value)}"`,
	);
};

/** One write of an edit, prepared and not yet committed. */
type EventWrite = PutCalendarObjectWrite | DeleteCalendarObjectWrite;

/**
 * Turns what a scoped edit resolved to into the store writes it is, in order.
 * The last one is what the patch applied to: for a split, the remainder, under
 * an id the caller has never seen.
 *
 * Both halves of a split are prepared before either is written, so a refusal
 * of either one commits nothing: half a split is never stored.
 */
const prepareScopedWrite = async (
	deps: CalendarEventDeps,
	collection: CalendarCollectionItem,
	object: CalendarObjectItem,
	write: ScopedWrite,
): Promise<CalendarOutcome<EventWrite[]>> => {
	const { accountConfigId, calendarId } = collection;
	if (write.kind === "Delete") {
		return {
			ok: true,
			value: [
				deleteCalendarObjectWrite({
					accountConfigId,
					calendarId,
					calendarObjectId: object.calendarObjectId,
				}),
			],
		};
	}
	const head = await prepareCalendarObject(collection, {
		accountConfigId,
		calendarId,
		resourceName: object.resourceName,
		icalData: write.icalData,
	});
	if (!head.ok) return head;
	if (write.kind === "Replace") return { ok: true, value: [head.value] };
	const following = await prepareCalendarObject(collection, {
		accountConfigId,
		calendarId,
		resourceName: `${deps.newId()}.ics`,
		icalData: write.following,
	});
	if (!following.ok) return following;
	return { ok: true, value: [head.value, following.value] };
};

/** Which part of an event an edit is for, and whether it takes that part away. */
type EditedPart = Pick<CalendarChangeItem, "kind" | "recurrenceId">;

const partOf = (
	kind: CalendarChangeItem["kind"],
	{ scope, recurrenceId }: Pick<ScopedRequest, "scope" | "recurrenceId">,
): EditedPart => ({
	kind,
	recurrenceId:
		scope === RecurrenceScope.This ? toUtcIso(Date.parse(recurrenceId)) : "",
});

/**
 * Puts an event and its open change back as they were before an edit whose job
 * couldn't be queued. False when somebody had the edit before that: a job that
 * is there after all, or a newer edit with a job of its own. It then stays.
 */
const takeBack = async (
	deps: CalendarEventDeps,
	edit: Omit<ConnectedUndo, "stored">,
): Promise<boolean> => {
	const writes = await planConnectedUndo({
		...edit,
		stored: await deps.calendarStore.repos.calendarChange.find(
			edit.change.accountConfigId,
			edit.change.calendarObjectId,
		),
	});
	if (!writes) return false;
	return deps.calendarStore.commit(writes).then(
		() => true,
		(error: unknown) => {
			if (error instanceof CalendarOvertakenError) return false;
			throw error;
		},
	);
};

/**
 * Stores an edit in a connected calendar, and queues the job that sends it out.
 *
 * An edit of a part that already has a pending change, and the delete of the
 * whole event, reconcile: they take the place of that change, and the
 * provider's answer sets them right. Every other edit waits, and is refused
 * until the open change is settled.
 *
 * When the job can't be queued, the edit is taken back and the request fails, so
 * the same request can be sent again.
 */
const commitConnected = async (
	deps: CalendarEventDeps,
	collection: CalendarCollectionItem,
	object: CalendarObjectItem | null,
	write: EventWrite,
	part: EditedPart,
): Promise<CalendarOutcome<null>> => {
	const { accountConfigId, accountId } = collection;
	const open =
		object &&
		(await deps.calendarStore.repos.calendarChange.find(
			accountConfigId,
			object.calendarObjectId,
		));
	const planned = await planConnectedEdit({
		collection,
		object,
		open,
		write,
		...part,
		changeId: deps.newId(),
	});
	if (!planned.ok) return planned;
	const { writes, change } = planned.value;
	await deps.calendarStore.commit(writes);
	if (change) {
		await deps.pushChange({ ...change, accountId }).catch(async (error) => {
			if (await takeBack(deps, { collection, object, open, write, change }))
				throw error;
		});
	}
	return { ok: true, value: null };
};

/**
 * Commits an edit as one write set and reads back what it stored, in write
 * order. A split is two resources, and half of one is a series the user sees
 * twice or not at all.
 */
const commitEdit = async (
	deps: CalendarEventDeps,
	collection: CalendarCollectionItem,
	object: CalendarObjectItem | null,
	writes: EventWrite[],
	part: EditedPart,
): Promise<CalendarOutcome<CalendarObjectItem[]>> => {
	if (isConnected(collection)) {
		const [write, ...others] = writes;
		if (!write || others.length > 0) {
			throw new Error("an edit in a connected calendar is one write");
		}
		const stored = await commitConnected(deps, collection, object, write, part);
		if (!stored.ok) return stored;
	} else {
		await deps.calendarStore.commit(writes);
	}
	const written: CalendarObjectItem[] = [];
	for (const write of writes) {
		if (write.kind === "DeleteObject") continue;
		written.push(await readWrittenObject(deps.calendarStore, write));
	}
	return { ok: true, value: written };
};

/**
 * Runs an edit once more when what it had read was overtaken before it landed.
 * Nothing was written then, so it reads again and decides again.
 */
const decidingAgain = <T>(edit: () => Promise<T>): Promise<T> =>
	edit().catch((error: unknown) => {
		if (error instanceof CalendarOvertakenError) return edit();
		throw error;
	});

/** An event write, where it landed, and the scheduling messages it queued. */
export interface ScheduledWrite<T> {
	collection: CalendarCollectionItem;
	object: T;
	sends: CalendarSchedulingSend[];
}

/**
 * Queues every planned message, one outbox row each, from the account the plan
 * names. The rows are the pending records; the send worker settles each one.
 * In a connected calendar the provider tells the guests, so remit mails nobody.
 */
const queueSends = async (
	deps: CalendarEventDeps,
	collection: CalendarCollectionItem,
	sends: SchedulingSends<Organizer> | null,
): Promise<CalendarSchedulingSend[]> => {
	if (!sends || isConnected(collection)) return [];
	const { accountConfigId } = collection;
	const queued: CalendarSchedulingSend[] = [];
	for (const plan of sends.plans) {
		const message = await buildSchedulingMessage(plan.icalData, {
			method: plan.method,
			now: deps.now(),
			attendee: plan.attendee,
			recurrenceId: plan.recurrenceId,
			collectionTimezone: plan.collectionTimezone,
		});
		const subject = schedulingSubject(
			plan.method,
			message.summary,
			plan.answer,
		);
		const row = await deps.queueScheduled(
			{
				accountId: sends.from.accountId,
				accountConfigId,
				fromAddress: sends.from.email,
				toAddresses: [plan.recipient.email],
				subject,
				textBody: schedulingBody(subject, message.icalData),
			},
			{
				calendarObjectId: plan.calendarObjectId,
				recipient: plan.recipient.email,
				method: plan.method,
				sequence: message.sequence,
				icalData: message.icalData,
			},
		);
		queued.push({
			email: plan.recipient.email,
			outboxMessageId: row.outboxMessageId,
			method: plan.method,
			status: row.status,
		});
	}
	return queued;
};

export const createCalendarEventFor = async (
	deps: CalendarEventDeps,
	accountConfigId: string,
	input: CreateCalendarEventInput,
): Promise<CalendarOutcome<ScheduledWrite<CalendarObjectItem>>> => {
	const collection = await findWritableCalendarFor(
		deps,
		accountConfigId,
		input.calendarId,
	);
	if (!collection.ok) return collection;

	const connected = isConnected(collection.value);
	const { accounts, chosenSender } = await organizersIn(
		deps,
		accountConfigId,
		collection.value,
	);
	const planned = planEventCreate(
		accounts,
		chosenSender,
		input.attendees ?? [],
		connected ? undefined : input.organizerAccountId,
	);
	if (!planned.ok) return planned;

	// In a connected calendar the name is also the event's id at the provider.
	// Every provider gets the same form: 32 hex digits, because a provider can
	// refuse some of the letters in remit's own ids.
	const id = connected ? randomUUID().replaceAll("-", "") : deps.newId();
	const built = await buildEventCalendar(
		eventFieldsOf(input),
		`${id}@reader.remit`,
		deps.now(),
	);
	if (!built.ok) return built;
	const icalData = planned.value
		? await applyGuestList(
				built.value,
				{ email: planned.value.organizer.email, displayName: "" },
				planned.value.guests,
			)
		: built.value;

	const write = await prepareCalendarObject(collection.value, {
		accountConfigId,
		calendarId: collection.value.calendarId,
		resourceName: connected ? id : `${id}.ics`,
		icalData,
	});
	if (!write.ok) return write;
	const stored = await commitEdit(deps, collection.value, null, [write.value], {
		kind: CalendarChangeKind.Put,
		recurrenceId: "",
	});
	if (!stored.ok) return stored;
	const object = stored.value[0] as CalendarObjectItem;
	const sends = planned.value
		? await queueSends(
				deps,
				collection.value,
				planCreateSends(planned.value, object, collection.value.timezone),
			)
		: [];
	return { ok: true, value: { collection: collection.value, object, sends } };
};

export interface ScopedRequest {
	calendarId: string;
	calendarObjectId: string;
	scope: RecurrenceScopeValue;
	recurrenceId: string;
	ifMatch: string | undefined;
}

interface ResolvedResource {
	collection: CalendarCollectionItem;
	object: CalendarObjectItem;
}

const resolveResource = async (
	deps: CalendarDeps,
	accountConfigId: string,
	request: Pick<ScopedRequest, "calendarId" | "calendarObjectId">,
	intent: "read" | "write",
): Promise<CalendarOutcome<ResolvedResource>> => {
	const collection =
		intent === "write"
			? await findWritableCalendarFor(deps, accountConfigId, request.calendarId)
			: await findCalendarFor(deps, accountConfigId, request.calendarId);
	if (!collection.ok) return collection;

	const object = await deps.calendarObject.find(
		request.calendarId,
		request.calendarObjectId,
	);
	if (!object) {
		return refuseCalendar(
			"NotFound",
			`no event ${request.calendarObjectId} in this calendar`,
		);
	}
	return { ok: true, value: { collection: collection.value, object } };
};

/**
 * A card whose answer wrote this event follows a later answer given on the
 * event, so the mail and the calendar never disagree about what was said.
 */
const settleAnsweredSuggestions = async (
	deps: CalendarEventDeps,
	accountConfigId: string,
	calendarObjectId: string,
	answer: CalendarInviteAnswer,
): Promise<void> => {
	const cards =
		await deps.calendarStore.repos.calendarSuggestion.listByAcceptedCalendarObjects(
			accountConfigId,
			[calendarObjectId],
		);
	if (cards.length === 0) return;
	await deps.calendarStore.commit(
		cards.map((card) => ({
			kind: "SettleSuggestion" as const,
			accountConfigId,
			suggestionId: card.suggestionId,
			settle: {
				state: SUGGESTION_STATE_OF_ANSWER[answer],
				acceptedCalendarObjectId: calendarObjectId,
			},
		})),
	);
};

const refuseStale = <T>(): CalendarOutcome<T> =>
	refuseCalendar(
		"EtagMismatch",
		"this event has been written since you read it — read it again and reapply the change",
	);

/**
 * Edits an event, and queues what the edit owes its guests.
 *
 * The calendar row is local truth and is written first. The outbox rows are
 * the pending records of the messages that follow it: an invitation to every
 * guest of an event the reader organizes, a cancellation to a guest the edit
 * removed, a reply to the organizer when the reader answers as a guest. The
 * outbox lives in another database and is not written in the calendar's
 * commit; a later edit made while an earlier message is still queued does not
 * wait for it, and each message carries the SEQUENCE of the bytes it was built
 * from, so a recipient keeps the newest.
 */
export const updateCalendarEventFor = async (
	deps: CalendarEventDeps,
	accountConfigId: string,
	request: ScopedRequest,
	patch: Partial<CalendarEventFields>,
	scheduling: EventSchedulingUpdate = {},
): Promise<CalendarOutcome<ScheduledWrite<CalendarObjectItem | null>>> => {
	const resolved = await resolveResource(
		deps,
		accountConfigId,
		request,
		"write",
	);
	if (!resolved.ok) return resolved;
	const { collection, object } = resolved.value;
	if (!etagMatches(request.ifMatch, object.etag)) return refuseStale();

	const parsed = await parsedOrThrow(object);
	const connected = isConnected(collection);
	if (connected && request.scope === RecurrenceScope.Following) {
		return refuseCalendar(
			"ScopeNotSupported",
			"in this calendar an edit is for one date or for all of them, not for this and following",
		);
	}
	if (
		organizedElsewhere(collection, parsed) &&
		(Object.keys(patch).length > 0 || scheduling.attendees !== undefined)
	) {
		return refuseCalendar(
			"NotOrganizer",
			"somebody else organizes this event, so you can only answer it or delete it",
		);
	}
	const { accounts, chosenSender } = await organizersIn(
		deps,
		accountConfigId,
		collection,
	);
	const { organizerAccountId, ...guestsAndAnswer } = scheduling;
	const planned = planEventUpdate(
		parsed,
		accounts,
		chosenSender,
		request.scope,
		connected ? guestsAndAnswer : { ...guestsAndAnswer, organizerAccountId },
	);
	if (!planned.ok) return planned;

	const write = await applyScopedUpdate(
		parsed,
		collection.timezone,
		{
			scope: request.scope,
			recurrenceId: request.recurrenceId,
			followingUid: followingUidOf(
				object.icalUid,
				`${deps.newId()}@reader.remit`,
			),
		},
		patch,
	);
	if (!write.ok) return write;
	if (write.value.kind === "Delete") {
		throw new Error("a scoped update resolved to a delete");
	}
	const part = partOf(CalendarChangeKind.Put, request);
	const shaped = await shapeScheduledUpdate(
		write.value,
		planned.value,
		scheduling,
		patch,
		collection.timezone,
		request.scope,
		part.recurrenceId,
		connected,
	);
	if (!shaped.ok) return shaped;

	const prepared = await prepareScopedWrite(
		deps,
		collection,
		object,
		shaped.value,
	);
	if (!prepared.ok) return prepared;
	const stored = await commitEdit(
		deps,
		collection,
		object,
		prepared.value,
		part,
	);
	if (!stored.ok) return stored;
	const written = stored.value;
	const result = written.at(-1) ?? null;
	if (
		scheduling.answer !== undefined &&
		request.scope === RecurrenceScope.All &&
		result
	) {
		await settleAnsweredSuggestions(
			deps,
			accountConfigId,
			result.calendarObjectId,
			scheduling.answer,
		);
	}

	const sends = await queueSends(
		deps,
		collection,
		await planUpdateSends(
			planned.value,
			accounts,
			scheduling,
			object,
			written,
			collection.timezone,
			request.scope,
			part.recurrenceId,
		),
	);
	return { ok: true, value: { collection, object: result, sends } };
};

/**
 * Deletes an event, or one occurrence of it, and queues what that owes its
 * guests: a cancellation each when the whole event goes, the shortened event
 * when part of a series does. Only an event the reader organizes owes anything.
 */
export const deleteCalendarEventFor = async (
	deps: CalendarEventDeps,
	accountConfigId: string,
	request: ScopedRequest,
): Promise<CalendarOutcome<ScheduledWrite<CalendarObjectItem | null>>> => {
	const resolved = await resolveResource(
		deps,
		accountConfigId,
		request,
		"write",
	);
	if (!resolved.ok) return resolved;
	const { collection, object } = resolved.value;
	if (!etagMatches(request.ifMatch, object.etag)) return refuseStale();

	const parsed = await parsedOrThrow(object);
	if (
		request.scope === RecurrenceScope.Following &&
		organizedElsewhere(collection, parsed)
	) {
		return refuseCalendar(
			"NotOrganizer",
			"somebody else organizes this event, so you can delete one date or all of them, not this and following",
		);
	}
	const write = await applyScopedDelete(parsed, collection.timezone, {
		scope: request.scope,
		recurrenceId: request.recurrenceId,
		followingUid: "",
	});
	if (!write.ok) return write;
	const prepared = await prepareScopedWrite(
		deps,
		collection,
		object,
		write.value,
	);
	if (!prepared.ok) return prepared;
	// Without its later dates a series is still there, so that is an edit of it.
	const takesPartAway =
		write.value.kind === "Delete" || request.scope === RecurrenceScope.This;
	const stored = await commitEdit(
		deps,
		collection,
		object,
		prepared.value,
		partOf(
			takesPartAway ? CalendarChangeKind.Delete : CalendarChangeKind.Put,
			request,
		),
	);
	if (!stored.ok) return stored;
	const result = stored.value.at(-1) ?? null;
	const sends = await queueSends(
		deps,
		collection,
		planDeleteSends(
			parsed,
			await accountsOf(deps, accountConfigId),
			object,
			result,
			collection.timezone,
		),
	);
	return { ok: true, value: { collection, object: result, sends } };
};

/** The collection holding a resource, found among the ones given. */
const locateResource = async (
	deps: CalendarDeps,
	collections: CalendarCollectionItem[],
	calendarObjectId: string,
): Promise<ResolvedResource | undefined> => {
	for (const collection of collections) {
		const object = await deps.calendarObject.find(
			collection.calendarId,
			calendarObjectId,
		);
		if (object) return { collection, object };
	}
	return undefined;
};

const readCalendarIds = (value: unknown): string[] => {
	if (typeof value === "string") return value === "" ? [] : [value];
	if (Array.isArray(value)) return value.filter((id) => typeof id === "string");
	return [];
};

export const answerRefusal = (error: { code: string; message: string }) => {
	switch (error.code) {
		case "NotFound":
			return notFound(error.message);
		case "EtagMismatch":
			return preconditionFailed(error.message);
		case "ChangeOpen":
			return conflict(error);
		default:
			return badRequest(error);
	}
};

export const readIfMatch = (
	context: Parameters<OperationHandler>[0],
): string | undefined => {
	const headers = (context.request.headers ?? {}) as Record<string, string>;
	return Object.entries(headers).find(
		([name]) => name.toLowerCase() === "if-match",
	)?.[1];
};

const scopedRequestOf = (
	context: Parameters<OperationHandler>[0],
): CalendarOutcome<ScopedRequest> => {
	const params = context.request.params as { calendarObjectId: string };
	const query = context.request.query as {
		calendarId?: string;
		scope?: string;
		recurrenceId?: string;
	};
	const scope = readScope(query.scope);
	if (!scope.ok) return scope;

	return {
		ok: true,
		value: {
			calendarId: query.calendarId ?? "",
			calendarObjectId: params.calendarObjectId,
			scope: scope.value,
			recurrenceId: query.recurrenceId ?? "",
			ifMatch: readIfMatch(context),
		},
	};
};

/** Invitations go out as mail, and a change in a connected calendar as a job. */
type EventWriteQueues = "smtp" | "calendar";

const writeDepsOf = (
	ctx: HandlerContext<EventWriteQueues>,
): CalendarEventDeps =>
	calendarEventDepsOf(
		calendarDepsOf(ctx.client),
		(input, part) => ctx.client.outboxQueue.createAndSendScheduled(input, part),
		pushCalendarChange(ctx.client.queues.calendar),
	);

export const CalendarEventOperations: Record<
	CalendarEventOperationIds,
	OperationHandler<CalendarEventOperationIds, EventWriteQueues>
> = {
	CalendarEventOperations_listCalendarEvents: async (
		context,
		ctx: HandlerContext,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const query = context.request.query as {
			from?: string;
			to?: string;
			calendarId?: string | string[];
			calendarObjectId?: string;
		};
		const window = readWindow(query.from, query.to);
		if (!window.ok) return badRequest(window.error);

		const deps = calendarDepsOf(ctx.client);
		const collections = await collectionsForListing(
			deps,
			accountConfigId,
			readCalendarIds(query.calendarId),
		);
		if (!collections.ok) return answerRefusal(collections.error);
		const self = selfOf(await accountsOf(deps, accountConfigId));
		const changes = await openChangesOf(
			deps,
			accountConfigId,
			collections.value,
		);
		const toResponse = (instance: CalendarInstance) =>
			toInstanceResponse(instance, changeOf(instance, changes));

		if (query.calendarObjectId) {
			const located = await locateResource(
				deps,
				collections.value,
				query.calendarObjectId,
			);
			if (!located) return { items: [] };
			const own = await listObjectInstances(
				deps,
				located.collection,
				located.object,
				window.value,
				self,
			);
			return { items: own.map(toResponse) };
		}

		const instances = await listCalendarInstances(
			deps,
			collections.value,
			window.value,
			self,
		);
		return { items: instances.map(toResponse) };
	},

	CalendarEventOperations_createCalendarEvent: async (
		context,
		ctx: HandlerContext<EventWriteQueues>,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const input = context.request.requestBody as CreateCalendarEventInput;
		const deps = writeDepsOf(ctx);

		const created = await decidingAgain(() =>
			createCalendarEventFor(deps, accountConfigId, input),
		);
		if (!created.ok) return answerRefusal(created.error);
		return toEventResponse(deps, created.value, created.value.sends);
	},
};

export const CalendarEventDetailOperations: Record<
	CalendarEventDetailOperationIds,
	OperationHandler<CalendarEventDetailOperationIds, EventWriteQueues>
> = {
	CalendarEventDetailOperations_getCalendarEvent: async (
		context,
		ctx: HandlerContext,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const request = scopedRequestOf(context);
		if (!request.ok) return badRequest(request.error);
		const deps = calendarDepsOf(ctx.client);

		const found =
			request.value.calendarId === ""
				? await locateResource(
						deps,
						await listCalendarsFor(deps, accountConfigId),
						request.value.calendarObjectId,
					)
				: undefined;
		if (request.value.calendarId === "" && !found) {
			return notFound(
				`no event ${request.value.calendarObjectId} on this account`,
			);
		}
		const resolved = found
			? ({ ok: true, value: found } as const)
			: await resolveResource(deps, accountConfigId, request.value, "read");
		if (!resolved.ok) return answerRefusal(resolved.error);
		return toEventResponse(
			deps,
			resolved.value,
			await pendingSends(
				deps,
				accountConfigId,
				resolved.value.object.calendarObjectId,
			),
		);
	},

	CalendarEventDetailOperations_updateCalendarEvent: async (
		context,
		ctx: HandlerContext<EventWriteQueues>,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const body = context.request
			.requestBody as Partial<UpdateCalendarEventInput>;
		const request = scopedRequestOf(context);
		if (!request.ok) return badRequest(request.error);
		const deps = writeDepsOf(ctx);

		const updated = await decidingAgain(() =>
			updateCalendarEventFor(
				deps,
				accountConfigId,
				request.value,
				pickEventUpdate(body),
				pickSchedulingUpdate(body),
			),
		);
		if (!updated.ok) return answerRefusal(updated.error);
		const { collection, object, sends } = updated.value;
		if (!object) throw new Error("a scoped update resolved to a delete");
		return toEventResponse(deps, { collection, object }, sends);
	},

	CalendarEventDetailOperations_deleteCalendarEvent: async (
		context,
		ctx: HandlerContext<EventWriteQueues>,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const request = scopedRequestOf(context);
		if (!request.ok) return badRequest(request.error);

		const deps = writeDepsOf(ctx);
		const removed = await decidingAgain(() =>
			deleteCalendarEventFor(deps, accountConfigId, request.value),
		);
		if (!removed.ok) return answerRefusal(removed.error);
		return { statusCode: 200, body: { sends: removed.value.sends } };
	},
};

export const CalendarFreeBusyOperations: Record<
	CalendarFreeBusyOperationIds,
	OperationHandler<CalendarFreeBusyOperationIds>
> = {
	CalendarFreeBusyOperations_listCalendarFreeBusy: async (
		context,
		ctx: HandlerContext,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const query = context.request.query as { from?: string; to?: string };
		const window = readWindow(query.from, query.to);
		if (!window.ok) return badRequest(window.error);

		const deps = calendarDepsOf(ctx.client);
		const collections = (await listCalendarsFor(deps, accountConfigId)).filter(
			(collection) =>
				collection.componentSet === CalendarComponentSet.VeventOnly,
		);
		const spans = await listBusySpans(
			deps,
			collections,
			window.value,
			selfOf(await accountsOf(deps, accountConfigId)),
		);
		const items: CalendarFreeBusySpan[] = spans.map((span) => ({
			start: toOffsetIso(span.startMs, "UTC"),
			end: toOffsetIso(span.endMs, "UTC"),
		}));
		return { items };
	},
};
