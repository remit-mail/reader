import type {
	CalendarSuggestionItem,
	ICalendarSuggestionRepository,
	PutCalendarSuggestionInput,
} from "@remit/data-ports";
import {
	CalendarInviteMethod,
	CalendarSuggestionState,
} from "@remit/domain-enums";
import type ICAL from "ical.js";
import type { CalendarResult } from "./errors.js";
import { expandCalendar } from "./expand.js";
import type { ParsedCalendar } from "./parse.js";
import { parseCalendar, parseEventPart } from "./parse.js";
import { projectCalendar, readString } from "./project.js";
import { toUtcIso } from "./time.js";
import { CalendarWork, refusing } from "./work.js";

/** What offering one card costs. */
const CARD_WORK = 10_000;

const OPEN_ENDED_SERIES = "9999-12-31T23:59:59Z";
const EARLIEST_INSTANT = new Date(0).toISOString();

const METHOD_BY_ICAL: Record<string, CalendarSuggestionItem["method"]> = {
	REQUEST: CalendarInviteMethod.Request,
	REPLY: CalendarInviteMethod.Reply,
	CANCEL: CalendarInviteMethod.Cancel,
	COUNTER: CalendarInviteMethod.Counter,
	PUBLISH: CalendarInviteMethod.Publish,
};

/**
 * A `CAL-ADDRESS` as a plain mail address. RFC 5545 3.3.3 writes one as a URI,
 * which in practice is always `mailto:`; a card shows a person, not a URI.
 */
export const mailAddressOf = (calAddress: string): string =>
	calAddress.replace(/^mailto:/i, "");

/** The iTIP method a VCALENDAR declared, `None` when it declared no METHOD. */
export const inviteMethodOf = (
	component: ICAL.Component,
): CalendarSuggestionItem["method"] =>
	METHOD_BY_ICAL[readString(component, "method").toUpperCase()] ??
	CalendarInviteMethod.None;

/**
 * The one date of a series that this mail cancels, as the `master`. Null for any
 * other mail, also for the cancellation of a whole event.
 */
export const cancelledDateOf = async (
	icalData: string,
	work?: CalendarWork,
): Promise<ParsedCalendar | null> => {
	const part = await parseEventPart(icalData, work);
	return part.ok &&
		part.value.master.hasProperty("recurrence-id") &&
		inviteMethodOf(part.value.component) === CalendarInviteMethod.Cancel
		? part.value
		: null;
};

/**
 * The facts a suggestion carries beside its bytes, read out of the message's
 * iCalendar and nowhere else. Shares `projectCalendar` with the stored
 * resource, so a card and the event it becomes cannot disagree about when the
 * meeting is.
 */
export type CalendarSuggestionProjection = Pick<
	PutCalendarSuggestionInput,
	| "icalUid"
	| "sequence"
	| "method"
	| "summary"
	| "dtStart"
	| "dtEnd"
	| "endsAtUtc"
	| "allDay"
	| "location"
	| "organizer"
	| "zoneCertainty"
>;

const endsAtUtcOf = (
	calendar: ParsedCalendar,
	timezone: string,
	dtEnd: string,
): string => {
	const expansion = expandCalendar(calendar, timezone);
	if (expansion.expandedThrough !== "") return OPEN_ENDED_SERIES;
	const ends = expansion.occurrences.map((occurrence) => occurrence.endAt);
	if (ends.length === 0) return toUtcIso(Date.parse(dtEnd));
	return ends.reduce((latest, end) => (end > latest ? end : latest));
};

/**
 * Reads a message's `text/calendar` bytes into the facts a card is drawn from.
 *
 * Refusal is a returned value, as everywhere else in this package: the bytes
 * come from whatever client the organizer uses, and a mail carrying broken
 * iCalendar is an ordinary thing that must not fail the message's body sync.
 */
export const projectSuggestion = (
	icalData: string,
	timezone: string,
	work = new CalendarWork(),
): Promise<CalendarResult<CalendarSuggestionProjection>> =>
	refusing(() => projectInvitation(icalData, timezone, work));

const projectInvitation = async (
	icalData: string,
	timezone: string,
	work: CalendarWork,
): Promise<CalendarResult<CalendarSuggestionProjection>> => {
	work.spend(CARD_WORK);
	const event = await parseCalendar(icalData, work);
	const date = event.ok ? null : await cancelledDateOf(icalData, work);
	const parsed = date ? { ok: true as const, value: date } : event;
	if (!parsed.ok) return parsed;

	const projection = projectCalendar(parsed.value, timezone);
	if (!projection.ok) return projection;

	return {
		ok: true,
		value: {
			icalUid: projection.value.icalUid,
			sequence: projection.value.sequence,
			method: inviteMethodOf(parsed.value.component),
			summary: projection.value.summary,
			dtStart: projection.value.dtStart,
			dtEnd: projection.value.dtEnd,
			endsAtUtc: endsAtUtcOf(parsed.value, timezone, projection.value.dtEnd),
			allDay: projection.value.allDay,
			location: readString(parsed.value.master, "location"),
			organizer: mailAddressOf(readString(parsed.value.master, "organizer")),
			zoneCertainty: projection.value.zoneCertainty,
		},
	};
};

export interface RecordCalendarSuggestionInput {
	accountConfigId: string;
	messageId: string;
	bodyPartId: string;
	source: CalendarSuggestionItem["source"];
	/** The VCALENDAR text as it arrived in the message. */
	icalData: string;
	/**
	 * IANA zone a floating time in the invitation is read in — the zone of the
	 * collection the event would land in. An invitation whose DTSTART names no
	 * zone is RFC 5545 floating time, and reading it anywhere but where the
	 * user's calendar lives puts the meeting at the wrong hour.
	 */
	timezone: string;
	/** The work every calendar part of one message shares. */
	work?: CalendarWork;
}

export interface RecordedCalendarSuggestion {
	suggestion: CalendarSuggestionItem;
	/** The revisions this one replaced, already marked `Superseded`. */
	superseded: CalendarSuggestionItem[];
}

/**
 * Every wanted suggestion the account holds in one state. Drained rather than read as
 * one page: the page size is a repository detail, and a supersession that
 * missed the older revision because it sat on page two would leave two live
 * cards for one event.
 */
export const listInState = async (
	repo: ICalendarSuggestionRepository,
	accountConfigId: string,
	state: CalendarSuggestionItem["state"],
	wanted: (candidate: CalendarSuggestionItem) => boolean,
): Promise<CalendarSuggestionItem[]> => {
	const items: CalendarSuggestionItem[] = [];
	let continuationToken: string | undefined;
	do {
		const page = await repo.listByState(accountConfigId, state, {
			endsAfter: EARLIEST_INSTANT,
			continuationToken,
		});
		items.push(...page.items.filter(wanted));
		continuationToken = page.continuationToken;
	} while (continuationToken);
	return items;
};

/**
 * Records what one message offers, and retires the revision it replaces.
 *
 * A revision is a new row, never an edit. The organizer's `SEQUENCE` is what
 * orders them (RFC 5545 3.8.7.4): a later message carrying the same `UID` with
 * a higher value leaves the earlier card in place as `Superseded` and writes a
 * new `Pending` one, so the message the old card came from still has its card
 * and the user can see which revision they are being asked about.
 *
 * Only a `Pending` suggestion is superseded. An answered one is a decision the
 * user already took, and a later message does not get to erase it — a
 * cancellation of an accepted event arrives as its own `Cancel` suggestion and
 * waits for the user like everything else. The cancellation of one date retires
 * nothing: the invitation to the other dates still stands.
 *
 * The new row is written before the old ones are retired. A failure between
 * the two leaves two live cards, which a person can see and act on; the other
 * order would leave the event with none.
 *
 * Retiring is a compare-and-set for the same reason the read and the write are
 * two steps: a person can accept a card between them, and an unconditional
 * write would replace their acceptance with `Superseded` and blank the id of
 * the event it put in their calendar. A card answered in the gap keeps its
 * answer and is simply not reported as superseded.
 *
 * Every earlier revision already retired is pointed at this one too, so a
 * card three revisions back opens the newest in one step rather than walking
 * the chain a revision at a time.
 */
export const recordCalendarSuggestion = async (
	repo: ICalendarSuggestionRepository,
	input: RecordCalendarSuggestionInput,
): Promise<CalendarResult<RecordedCalendarSuggestion>> => {
	const projection = await projectSuggestion(
		input.icalData,
		input.timezone,
		input.work,
	);
	if (!projection.ok) return projection;

	const suggestion = await repo.put({
		accountConfigId: input.accountConfigId,
		messageId: input.messageId,
		bodyPartId: input.bodyPartId,
		source: input.source,
		icalData: input.icalData,
		...projection.value,
	});

	if (
		suggestion.method === CalendarInviteMethod.Cancel &&
		(await cancelledDateOf(input.icalData))
	) {
		return { ok: true, value: { suggestion, superseded: [] } };
	}

	const olderRevision = (candidate: CalendarSuggestionItem): boolean =>
		candidate.icalUid === suggestion.icalUid &&
		candidate.suggestionId !== suggestion.suggestionId &&
		candidate.sequence < suggestion.sequence;

	const stale = await listInState(
		repo,
		input.accountConfigId,
		CalendarSuggestionState.Pending,
		olderRevision,
	);

	const superseded: CalendarSuggestionItem[] = [];
	for (const candidate of stale) {
		const retired = await repo.supersedeIfPending(
			input.accountConfigId,
			candidate.suggestionId,
			suggestion.messageId,
		);
		if (retired) superseded.push(retired);
	}

	const retiredEarlier = await listInState(
		repo,
		input.accountConfigId,
		CalendarSuggestionState.Superseded,
		(candidate) =>
			olderRevision(candidate) &&
			candidate.supersededByMessageId !== suggestion.messageId,
	);
	for (const candidate of retiredEarlier) {
		await repo.repointSuperseded(
			input.accountConfigId,
			candidate.suggestionId,
			suggestion.messageId,
		);
	}

	return { ok: true, value: { suggestion, superseded } };
};
