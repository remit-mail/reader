import { randomUUID } from "node:crypto";
import type {
	CalendarEventInstance,
	CalendarEventResponse,
	CalendarFreeBusyResponse,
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
	type BusySpan,
	buildEventCalendar,
	type CalendarEventFields,
	type CalendarInstance,
	type CalendarWindow,
	countAttendees,
	deleteCalendarObjectWrite,
	type EventSchedulingUpdate,
	eventWrite,
	followingUidOf,
	kindOf,
	listBusyEvents,
	listCalendarInstances,
	listObjectInstances,
	mergeBusySpans,
	messageSubjectOf,
	OFFSET_BEARING,
	organizedElsewhere,
	organizerOf,
	organizersOf,
	type ParsedCalendar,
	parseCalendar,
	participationOf,
	planConnectedEdit,
	planCreateSends,
	planDeleteSends,
	planEventCreate,
	planEventUpdate,
	planUpdateSends,
	prepareCalendarObject,
	putChange,
	type RecurrenceScopeValue,
	readWrittenObject,
	type SchedulingSends,
	type ScopedWrite,
	SUGGESTION_STATE_OF_ANSWER,
	saysTheSame,
	selfAddressSet,
	selfIn,
	shapeScheduledUpdate,
	shapeShortenedSeries,
	toOffsetIso,
	toUtcIso,
} from "@remit/calendar-service";
import type {
	AccountItem,
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	DeleteCalendarObjectWrite,
	PutCalendarObjectWrite,
	RequireEventWrite,
} from "@remit/data-ports";
import { CalendarOvertakenError } from "@remit/data-ports/errors";
import { base36uuid, deriveCalendarObjectId } from "@remit/data-ports/id";
import {
	CalendarChangeKind,
	CalendarComponentSet,
	CalendarInviteMethod,
	CalendarSource,
	RecurrenceScope,
} from "@remit/domain-enums";
import {
	type PushCalendarChange,
	pushCalendarChange,
} from "../service/calendar-change-push.js";
import {
	mailsAbout,
	type SchedulingOutbox,
	saveAndSend,
	sendOf,
	sendUnsent,
} from "../service/calendar-sends.js";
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
	turnedOnOf,
} from "./calendar.js";
import { chosenInvitationSender } from "./user-settings.js";

/**
 * The widest window a single read may ask for. A year covers every view the
 * client has — a year grid is the coarsest — and keeps one request from asking
 * the server to expand a decade of a daily series.
 */
export const CALENDAR_MAX_WINDOW_DAYS = 366;

const MAX_WINDOW_MS = CALENDAR_MAX_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/**
 * What an event write needs beyond the reads: ids, a clock, the outbox, and the
 * queue of what goes to the provider of a connected calendar.
 */
export interface CalendarEventDeps extends CalendarDeps {
	newId: () => string;
	now: () => Date;
	outbox: SchedulingOutbox;
	pushChange: PushCalendarChange;
}

export const calendarEventDepsOf = (
	deps: CalendarDeps,
	outbox: SchedulingOutbox,
	pushChange: PushCalendarChange,
): CalendarEventDeps => ({
	...deps,
	newId: base36uuid,
	now: () => new Date(),
	outbox,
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

/**
 * The account config's accounts: who the reader is, and who can send. A removed
 * one is neither, though its row can still be there.
 */
const accountsOf = async (
	deps: CalendarDeps,
	accountConfigId: string,
): Promise<AccountItem[]> =>
	(await deps.accounts.listAllByAccountConfig(accountConfigId)).filter(
		(account) => account.deletedAt === undefined,
	);

/** Who can organize an event in this calendar and answer one. */
const organizersIn = async (
	deps: CalendarDeps,
	accountConfigId: string,
	collection: CalendarCollectionItem,
	asked?: string,
): Promise<
	ReturnType<typeof organizersOf> & { chosenSender: string | undefined }
> => ({
	...organizersOf(collection, await accountsOf(deps, accountConfigId), asked),
	chosenSender: await chosenInvitationSender(
		deps.accountSetting,
		accountConfigId,
	),
});

const selfOf = (accounts: readonly AccountItem[]): ReadonlySet<string> =>
	selfAddressSet(accounts.map((account) => account.email));

const toInstanceResponse = (
	instance: CalendarInstance,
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

/**
 * An event as the API returns it: the stored row, plus the guest list read
 * from its bytes, and the reader's own place on it.
 */
export const toEventResponse = async (
	deps: CalendarDeps,
	{ collection, object }: ResolvedResource,
	sends: CalendarSchedulingSend[],
): Promise<CalendarEventResponse> => {
	const { accountConfigId } = collection;
	const parsed = await parsedOrThrow(object);
	const { master } = parsed;
	const attendees = attendeesOf(master);
	const self = selfOf(await accountsOf(deps, accountConfigId));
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
export type EventWrite = PutCalendarObjectWrite | DeleteCalendarObjectWrite;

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
		resourceName: deps.newId(),
		icalData: write.following,
	});
	if (!following.ok) return following;
	return { ok: true, value: [head.value, following.value] };
};

/**
 * Which part of an event an edit is for, whether it takes that part away, and
 * what it starts from when that isn't the event as it is stored.
 */
type EditedPart = Pick<CalendarChangeItem, "kind" | "recurrenceId"> & {
	startsFrom?: string | undefined;
};

const partOf = (
	kind: CalendarChangeItem["kind"],
	{ scope, recurrenceId }: Pick<ScopedRequest, "scope" | "recurrenceId">,
): EditedPart => ({
	kind,
	recurrenceId:
		scope === RecurrenceScope.This ? toUtcIso(Date.parse(recurrenceId)) : "",
});

type ConnectedEditDeps = Pick<
	CalendarEventDeps,
	"calendarStore" | "newId" | "pushChange"
>;

/**
 * Stores an edit in a connected calendar, and queues the job that sends it out. An
 * edit whose job can't be queued is taken back, and the caller hears why.
 *
 * An edit of a part that already has a pending change, and the delete of the
 * whole event, reconcile: they take the place of that change, and the
 * provider's answer sets them right. Every other edit waits, and is refused
 * until the open change is settled.
 */
export const commitConnected = async (
	deps: ConnectedEditDeps,
	collection: CalendarCollectionItem,
	object: CalendarObjectItem | null,
	write: EventWrite,
	part: EditedPart,
	elsewhere: readonly RequireEventWrite[],
): Promise<CalendarOutcome<null>> => {
	const { accountConfigId, accountId } = collection;
	const calendarObjectId = resourceIdOf(write);
	const changeId = deps.newId();
	const { calendarChange, calendarObject } = deps.calendarStore.repos;
	const open = await calendarChange.find(accountConfigId, calendarObjectId);
	const planned = await planConnectedEdit({
		collection,
		object,
		change: open,
		write,
		...part,
		changeId,
	});
	if (!planned.ok) return planned;
	const { writes, isSent } = planned.value;
	await deps.calendarStore.commit([...writes, ...elsewhere]);
	const change = { accountId, accountConfigId, calendarObjectId, changeId };
	if (!isSent) return { ok: true, value: null };
	await deps.pushChange(change).catch(async (error: unknown) => {
		const stored = await calendarChange.find(accountConfigId, calendarObjectId);
		// The queue can have taken the job without an answer, and then a newer edit or
		// the end of this one stays.
		if (stored?.changeId !== changeId) throw error;
		const { calendarId } = collection;
		const event = { accountConfigId, calendarObjectId };
		const before = await eventWrite(
			collection,
			stored.resourceName,
			object?.icalData ?? null,
		);
		if (!before.ok) throw error;
		await deps.calendarStore.commit([
			{
				kind: "RequireEvent",
				...event,
				object: await calendarObject.find(calendarId, calendarObjectId),
				change: stored,
			},
			before.value,
			open ? putChange(open) : { kind: "DeleteChange", ...event },
		]);
		throw error;
	});
	return { ok: true, value: null };
};

const resourceIdOf = (write: EventWrite): string =>
	write.kind === "DeleteObject"
		? write.calendarObjectId
		: deriveCalendarObjectId(
				write.object.calendarId,
				write.object.resourceName,
			);

/** The resources a write set leaves behind, in write order. */
const resourcesOf = (writes: readonly EventWrite[]) =>
	writes.flatMap((write) =>
		write.kind === "DeleteObject"
			? []
			: [
					{
						calendarObjectId: resourceIdOf(write),
						icalData: write.object.icalData,
					},
				],
	);

/** Whether a write leaves an event with a date. A series can lose its last one. */
const leavesDates = (write: EventWrite): boolean =>
	write.kind === "PutObject" &&
	(write.occurrences.length > 0 || write.object.expandedThrough !== "");

const readWritten = async (
	deps: CalendarEventDeps,
	writes: readonly EventWrite[],
): Promise<CalendarObjectItem[]> => {
	const written: CalendarObjectItem[] = [];
	for (const write of writes) {
		if (write.kind === "DeleteObject") continue;
		written.push(await readWrittenObject(deps.calendarStore, write));
	}
	return written;
};

/**
 * Commits an edit as one write set. A split is two resources, and half of one is
 * a series the user sees twice or not at all.
 *
 * The commit holds only while the event is the one that was read. So of two
 * tries at the same edit one is saved, and the other reads the event again.
 */
const commitEdit = async (
	deps: CalendarEventDeps,
	{ accountConfigId }: CalendarCollectionItem,
	object: CalendarObjectItem | null,
	writes: EventWrite[],
	elsewhere: readonly RequireEventWrite[],
): Promise<void> => {
	await deps.calendarStore.commit([
		{
			kind: "RequireEvent",
			accountConfigId,
			calendarObjectId: resourceIdOf(writes[0]),
			object,
			change: null,
		},
		...elsewhere,
		...writes,
	]);
};

/**
 * Runs an edit once more when what it had read was overtaken before it landed.
 * Nothing was written then, so it reads again and decides again.
 */
export const decidingAgain = <T>(edit: () => Promise<T>): Promise<T> =>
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

/** One edit of an event, ready to be stored. */
interface EventEdit {
	collection: CalendarCollectionItem;
	/** The event as it was read, null for a new one. */
	object: CalendarObjectItem | null;
	writes: EventWrite[];
	part: EditedPart;
	/** What the guests or the organizer hear, when Remit tells them. */
	sends: SchedulingSends<Organizer> | null;
	/** Every guest of the event after an edit that is no answer. */
	guests?: readonly string[] | undefined;
	/** The other places that a new event must not be in. */
	elsewhere?: readonly RequireEventWrite[];
}

type SaveEdit = (
	deps: CalendarEventDeps,
	edit: EventEdit,
) => Promise<CalendarOutcome<CalendarSchedulingSend[]>>;

/** Remit is the only one that has the event, and it mails the guests itself. */
const saveHere: SaveEdit = async (deps, edit) => {
	const { collection, object, writes, sends, guests, elsewhere = [] } = edit;
	const { accountConfigId, calendarId, timezone } = collection;
	const [write] = writes;
	if (
		object &&
		guests &&
		writes.length === 1 &&
		write.kind === "PutObject" &&
		(await saysTheSame(write.object.icalData, object.icalData, timezone))
	) {
		const subject = await messageSubjectOf(object.icalData);
		const isOwed = async ({
			method,
			recipient,
			icalData,
		}: Parameters<Parameters<typeof sendUnsent>[3]>[0]) =>
			method === CalendarInviteMethod.Cancel
				? !guests.includes(recipient) ||
					(await messageSubjectOf(icalData)) !== subject
				: guests.includes(recipient) &&
					(await saysTheSame(icalData, object.icalData, timezone));
		const { calendarObjectId } = object;
		return {
			ok: true,
			value: await sendUnsent(deps, accountConfigId, calendarObjectId, isOwed),
		};
	}
	const commit = () => commitEdit(deps, collection, object, writes, elsewhere);
	if (!sends) {
		await commit();
		return { ok: true, value: [] };
	}
	const { sends: queued } = await saveAndSend(
		deps,
		accountConfigId,
		sends,
		commit,
		() =>
			deps.calendarObject
				.find(calendarId, resourceIdOf(write))
				.then((found) => found?.etag === object?.etag),
	);
	return { ok: true, value: queued };
};

/** The provider gets the change from a job, and tells the guests itself. */
const saveAtProvider: SaveEdit = async (
	deps,
	{ collection, object, writes: [write], part, elsewhere = [] },
) => {
	const stored = await commitConnected(
		deps,
		collection,
		object,
		write,
		part,
		elsewhere,
	);
	return stored.ok ? { ok: true, value: [] } : stored;
};

const SAVES: Record<CalendarCollectionItem["source"], SaveEdit> = {
	[CalendarSource.Default]: saveHere,
	[CalendarSource.UserCreated]: saveHere,
	[CalendarSource.MailDerived]: saveHere,
	[CalendarSource.Subscribed]: () => {
		throw new Error("a calendar by address takes no edit");
	},
	[CalendarSource.Connected]: saveAtProvider,
};

/** The one way to store an edit of an event, in every kind of calendar. */
const saveEdit = async (
	deps: CalendarEventDeps,
	edit: EventEdit,
): Promise<CalendarOutcome<ScheduledWrite<CalendarObjectItem | null>>> => {
	const { collection, writes } = edit;
	const saved = await SAVES[collection.source](deps, edit);
	if (!saved.ok) return saved;
	const object = (await readWritten(deps, writes)).at(-1) ?? null;
	return { ok: true, value: { collection, object, sends: saved.value } };
};

/** Each calendar of the person that can hold their event with this id. */
const placesOf = async (
	deps: CalendarDeps,
	accountConfigId: string,
	eventId: string,
): Promise<
	{ collection: CalendarCollectionItem; calendarObjectId: string }[]
> =>
	(await deps.calendarCollection.listByAccountConfig(accountConfigId)).map(
		(collection) => ({
			collection,
			calendarObjectId: deriveCalendarObjectId(collection.calendarId, eventId),
		}),
	);

/** The person's own event that an earlier try at `eventId` made, if there is one. */
const findMadeBefore = async (
	deps: CalendarDeps,
	places: Awaited<ReturnType<typeof placesOf>>,
): Promise<ResolvedResource | null> => {
	for (const { collection, calendarObjectId } of places) {
		const { calendarId } = collection;
		const object = await deps.calendarObject.find(calendarId, calendarObjectId);
		if (object) return { collection, object };
	}
	return null;
};

/** Edits an event as it was read before. When it changed since, the caller reads it again. */
const updateAsRead = async (
	...edit: Parameters<typeof updateCalendarEventFor>
): ReturnType<typeof updateCalendarEventFor> => {
	const updated = await updateCalendarEventFor(...edit);
	if (!updated.ok && updated.error.code === "EtagMismatch") {
		throw new CalendarOvertakenError();
	}
	return updated;
};

/**
 * Creates an event. An `eventId` that an earlier try made an event under is an
 * edit of that event, so the last text counts and there is one event.
 */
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

	const places =
		input.eventId === undefined
			? []
			: await placesOf(deps, accountConfigId, input.eventId);
	const before = await findMadeBefore(deps, places);
	if (before) return makeAgain(deps, before, input);

	const { accounts, chosenSender, organizerAccountId } = await organizersIn(
		deps,
		accountConfigId,
		collection.value,
		input.organizerAccountId,
	);
	const planned = planEventCreate(
		accounts,
		chosenSender,
		input.attendees ?? [],
		organizerAccountId,
	);
	if (!planned.ok) return planned;

	// Its name is its id at a provider too. A provider can refuse some of the
	// letters in remit's own ids, so it is 32 hex digits everywhere.
	const id = randomUUID().replaceAll("-", "");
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
		resourceName: input.eventId ?? id,
		icalData,
	});
	if (!write.ok) return write;
	const saved = await saveEdit(deps, {
		collection: collection.value,
		object: null,
		writes: [write.value],
		part: { kind: CalendarChangeKind.Put, recurrenceId: "" },
		sends:
			planned.value &&
			planCreateSends(
				planned.value,
				resourcesOf([write.value])[0],
				collection.value.timezone,
			),
		// Of two tries at once for two calendars, one makes the event.
		elsewhere: places
			.filter(
				({ collection: { calendarId } }) =>
					calendarId !== collection.value.calendarId,
			)
			.map(({ calendarObjectId }) => ({
				kind: "RequireEvent",
				accountConfigId,
				calendarObjectId,
				object: null,
				change: null,
			})),
	});
	if (!saved.ok) return saved;
	return { ok: true, value: withEvent(saved.value) };
};

/** Guests that the input says nothing about stay: a program adds them afterwards. */
const makeAgain = async (
	deps: CalendarEventDeps,
	{ collection, object }: ResolvedResource,
	input: CreateCalendarEventInput,
): Promise<CalendarOutcome<ScheduledWrite<CalendarObjectItem>>> => {
	const { attendees, organizerAccountId } = input;
	const { master } = await parsedOrThrow(object);
	const again = await updateAsRead(
		deps,
		collection.accountConfigId,
		{
			calendarId: collection.calendarId,
			calendarObjectId: object.calendarObjectId,
			scope: RecurrenceScope.All,
			recurrenceId: "",
			ifMatch: object.etag,
		},
		eventFieldsOf(input),
		{
			...(attendees &&
				(attendees.length > 0 || attendeesOf(master).length > 0) && {
					attendees,
				}),
			organizerAccountId,
		},
	);
	if (!again.ok) return again;
	return { ok: true, value: withEvent(again.value) };
};

/** A save that leaves an event, as every one but a delete does. */
const withEvent = ({
	object,
	...rest
}: ScheduledWrite<CalendarObjectItem | null>): ScheduledWrite<CalendarObjectItem> => {
	if (!object) throw new Error("a save left no event");
	return { ...rest, object };
};

export interface ScopedRequest {
	calendarId: string;
	calendarObjectId: string;
	scope: RecurrenceScopeValue;
	recurrenceId: string;
	ifMatch: string | undefined;
}

export interface ResolvedResource {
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
 * The outbox rows are the pending records of the messages that follow it: an
 * invitation to every guest of an event the reader organizes, a cancellation to
 * a guest who is on none of the saved events any more, a reply to the organizer
 * when the reader answers as a guest. The outbox lives in another database and
 * is not written in the calendar's commit. A later edit made while an earlier
 * message is still queued does not wait for it, and each message carries the
 * SEQUENCE of the bytes it was built from, so a recipient keeps the newest.
 *
 * An edit that changes nothing mails nobody again. It only queues what an
 * earlier try stored and never sent.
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
	const kind = kindOf(collection);
	if (!kind.splitsSeries && request.scope === RecurrenceScope.Following) {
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
	const { accounts, chosenSender, organizerAccountId } = await organizersIn(
		deps,
		accountConfigId,
		collection,
		scheduling.organizerAccountId,
	);
	const planned = planEventUpdate(
		parsed,
		accounts,
		chosenSender,
		request.scope,
		{ ...scheduling, organizerAccountId },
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
		kind.guestsPerDate,
	);
	if (!shaped.ok) return shaped;

	const prepared = await prepareScopedWrite(
		deps,
		collection,
		object,
		shaped.value,
	);
	if (!prepared.ok) return prepared;
	const saved = await saveEdit(deps, {
		collection,
		object,
		writes: prepared.value,
		part,
		sends: await planUpdateSends(
			planned.value,
			accounts,
			scheduling,
			object,
			resourcesOf(prepared.value),
			collection.timezone,
			request.scope,
			part.recurrenceId,
		),
		guests:
			scheduling.answer === undefined
				? planned.value.guests.map(({ email }) => email)
				: undefined,
	});
	if (!saved.ok) return saved;
	const { object: result } = saved.value;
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
	return saved;
};

/**
 * Deletes an event, or one occurrence of it, and queues what that owes its
 * guests: a cancellation each when the whole event or one date goes, and the
 * series when it ends earlier. Only an event the reader organizes owes anything.
 *
 * A second delete finds no event. It queues the cancellations that the first one
 * stored and never sent.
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
	if (!resolved.ok) {
		if (resolved.error.code !== "NotFound") return resolved;
		const owner = await findWritableCalendarFor(
			deps,
			accountConfigId,
			request.calendarId,
		);
		if (!owner.ok) return owner;
		const sends = await sendUnsent(
			deps,
			accountConfigId,
			request.calendarObjectId,
			({ method }) => method === CalendarInviteMethod.Cancel,
		);
		if (sends.length === 0) return resolved;
		return {
			ok: true,
			value: { collection: owner.value, object: null, sends },
		};
	}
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
	const accounts = await accountsOf(deps, accountConfigId);
	const prepared = await prepareScopedWrite(
		deps,
		collection,
		object,
		request.scope === RecurrenceScope.Following
			? await shapeShortenedSeries(write.value, parsed, accounts)
			: write.value,
	);
	if (!prepared.ok) return prepared;
	// Without its later dates a series is still there, so that is an edit of it.
	const takesPartAway =
		write.value.kind === "Delete" || request.scope === RecurrenceScope.This;
	const part = partOf(
		takesPartAway ? CalendarChangeKind.Delete : CalendarChangeKind.Put,
		request,
	);
	return saveEdit(deps, {
		collection,
		object,
		writes: prepared.value,
		part,
		sends: await planDeleteSends(
			parsed,
			accounts,
			object,
			resourcesOf(prepared.value.filter(leavesDates)).at(-1) ?? null,
			collection.timezone,
			part.recurrenceId,
		),
	});
};

/** The collection holding a resource, found among the ones given. */
export const locateResource = async (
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
		ctx.client.outboxQueue,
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
		const accounts = await accountsOf(deps, accountConfigId);
		const shown = turnedOnOf(accounts, collections.value);
		const self = selfOf(accounts);

		if (query.calendarObjectId) {
			const located = await locateResource(deps, shown, query.calendarObjectId);
			if (!located) return { items: [] };
			const own = await listObjectInstances(
				deps,
				located.collection,
				located.object,
				window.value,
				self,
			);
			return { items: own.map(toInstanceResponse) };
		}

		const instances = await listCalendarInstances(
			deps,
			shown,
			window.value,
			self,
		);
		return { items: instances.map(toInstanceResponse) };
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
			(
				await mailsAbout(
					deps,
					accountConfigId,
					resolved.value.object.calendarObjectId,
				)
			).map(sendOf),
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

const toBusyTime = ({ startMs, endMs }: BusySpan) => ({
	start: toOffsetIso(startMs, "UTC"),
	end: toOffsetIso(endMs, "UTC"),
});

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
		const accounts = await accountsOf(deps, accountConfigId);
		const events = await listBusyEvents(
			deps,
			turnedOnOf(accounts, collections),
			window.value,
			selfOf(accounts),
		);
		const response: CalendarFreeBusyResponse = {
			items: mergeBusySpans(events).map(toBusyTime),
			events: events.map((event) => ({
				icalUid: event.icalUid,
				...toBusyTime(event),
			})),
		};
		return response;
	},
};
