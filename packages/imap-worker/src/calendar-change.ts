import {
	attendeesOf,
	type CalendarResult,
	calendarAddressOf,
	changedAtProvider,
	type EventPart,
	organizedElsewhere,
	parseEventPart,
	shownPartOf,
	withoutGuests,
	withProviderFieldsOf,
} from "@remit/calendar-service";
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarWrite,
	PutCalendarChangeWrite,
} from "@remit/data-ports";
import {
	base36uuid,
	deriveCalendarWriteId,
	deriveCalendarWriter,
} from "@remit/data-ports/id";
import { CalendarChangeKind, CalendarChangeState } from "@remit/domain-enums";
import type { RemotePart } from "@remit/mail-oauth-service";

/** Stores an open change with another state of it. */
export const putChange = ({
	accountId: _,
	createdAt: __,
	updatedAt: ___,
	...change
}: CalendarChangeItem): PutCalendarChangeWrite => ({
	kind: "PutChange",
	change,
});

const REASON_MAX_LENGTH = 512;

/** What the person is told when the provider deleted an event they had changed. */
export const DELETED_REASON = "You had changed it here.";

/** Why a change waits, with what of a repeating event it is about. */
export const reasonFor = async (
	{ recurrenceId, baseIcalData, icalData, attempt }: CalendarChangeItem,
	reason: string,
): Promise<string> => {
	const part = await parseEventPart(
		baseIcalData || icalData || attempt?.icalData || "",
	);
	const repeats =
		part.ok &&
		["rrule", "rdate"].some((line) => part.value.master.hasProperty(line));
	const ofSeries = repeats ? " This is about every date." : "";
	const about =
		recurrenceId === "" ? ofSeries : " This is about this date only.";
	return reason.slice(0, REASON_MAX_LENGTH - about.length) + about;
};

/** Whether others than the calendar are on the event, and hear of it from here. */
export const hasGuests = async (
	calendar: CalendarCollectionItem,
	icalData: string,
): Promise<boolean> => {
	const part = await parseEventPart(icalData);
	return (
		part.ok &&
		!organizedElsewhere(calendar, part.value) &&
		attendeesOf(part.value.master).some(
			({ email }) => email !== calendarAddressOf(calendar.remoteCalendarId),
		)
	);
};

const readable = (text: CalendarResult<string>): string => {
	if (text.ok) return text.value;
	throw new Error(`a stored change can't be read: ${text.error.code}`);
};

/** A new event goes in without its guests, so a repeat of it can't mail anybody. */
export const withoutGuestsOf = async (icalData: string): Promise<string> =>
	readable(await withoutGuests(icalData));

/** The last write that this account left on a part. Empty when there is none. */
export const ownWriteIn = (
	{ accountId }: Pick<CalendarChangeItem, "accountId">,
	writtenBy: RemotePart["writtenBy"],
): string => writtenBy[deriveCalendarWriter(accountId)] ?? "";

const landedTextOf = async (
	{ attempt, changeId, icalData }: CalendarChangeItem,
	writeId: string,
): Promise<string | null> => {
	if (writeId === "") return null;
	if (writeId === attempt?.writeId) return attempt.icalData;
	const texts = [icalData, icalData && (await withoutGuestsOf(icalData))];
	return (
		texts.find((text) => writeId === deriveCalendarWriteId(changeId, text)) ??
		null
	);
};

/**
 * The write of this change that landed on the part, also when somebody changed
 * the event since or brought a deleted one back. Null when the last
 * write of this account there is another one. A change can have no attempt and still have landed: the
 * database was put back to an earlier moment then.
 */
export const landedOn = async (
	change: CalendarChangeItem,
	{ writtenBy, icalData }: RemotePart,
): Promise<{
	/** Nothing of the change is left to send. */
	isWhole: boolean;
	/** What the rest of the change starts from. It holds the id of the write. */
	baseIcalData: string;
} | null> => {
	const text = await landedTextOf(change, ownWriteIn(change, writtenBy));
	if (text === null) return null;
	return {
		isWhole: text === change.icalData,
		baseIcalData: text && readable(await withProviderFieldsOf(text, icalData)),
	};
};

/**
 * The parts of an event with a change that waits for the person. The calendar
 * shows the provider's version of such an event, and the person's own when the
 * provider has none any more. Without a `baseIcalData` the provider has none.
 *
 * A change can have reached the provider all the same, when only the answer got
 * lost. It is done then, or starts from what landed when there is more in it.
 */
export const besideWaiting = async (
	change: CalendarChangeItem,
	parts: readonly RemotePart[],
): Promise<{ parts: readonly EventPart[]; writes: CalendarWrite[] }> => {
	const { recurrenceId, icalData, baseIcalData, kind } = change;
	const { accountConfigId, calendarObjectId } = change;
	const done: CalendarWrite = {
		kind: "DeleteChange",
		accountConfigId,
		calendarObjectId,
	};
	const isIts = ({ at }: RemotePart) => at.recurrenceId === recurrenceId;
	const last = parts
		.filter((part) => isIts(part) || part.at.recurrenceId === "")
		.at(-1);
	const landed = last && isIts(last) ? await landedOn(change, last) : null;
	if (landed?.isWhole) return { parts, writes: [done] };
	if (last?.state === "Cancelled") {
		if (kind === CalendarChangeKind.Delete) return { parts, writes: [done] };
		const theirs = { at: { ...last.at, recurrenceId }, icalData };
		// No write that is still on its way can land on a deleted event.
		const { attempt: _, ...rest } = change;
		const asked = {
			...rest,
			baseIcalData: "",
			state: CalendarChangeState.Conflict,
			reason: await reasonFor(change, DELETED_REASON),
		};
		return {
			parts: [
				...parts.filter((part) => part !== last),
				{ ...theirs, state: "Present" },
			],
			writes: baseIcalData === "" ? [] : [putChange(asked)],
		};
	}
	if (landed && landed.baseIcalData !== baseIcalData) {
		const { attempt: _, ...rest } = change;
		const { baseIcalData } = landed;
		return { parts, writes: [putChange({ ...rest, baseIcalData })] };
	}
	const isBack = last && isIts(last) && baseIcalData === "";
	return {
		parts,
		writes: isBack
			? [putChange({ ...change, baseIcalData: last.icalData })]
			: [],
	};
};

/** Whether the event shows something else to answer about than it did. */
const showsAnother = async (
	change: CalendarChangeItem,
	shown: { before: string; after: string },
	{ timezone, remoteCalendarId }: CalendarCollectionItem,
): Promise<boolean> => {
	const partIn = (icalData: string) =>
		shownPartOf(change, { icalData }, timezone);
	const before = await partIn(shown.before);
	const theirs = await partIn(shown.after);
	const changed = await changedAtProvider({ before, theirs }, timezone);
	if (!changed.ok || changed.value.length > 0) return true;
	const own = calendarAddressOf(remoteCalendarId);
	const ownAnswerIn = async (icalData: string) => {
		const part = await parseEventPart(icalData);
		if (!part.ok) return undefined;
		return attendeesOf(part.value.master).find(({ email }) => email === own)
			?.status;
	};
	return (await ownAnswerIn(before)) !== (await ownAnswerIn(theirs));
};

/**
 * What a read writes of a change that waits, once the person has something else
 * to answer than before: the event shows another version, or the provider has
 * none any more, or has one again. The change then gets a new id, so an answer to
 * what they saw before is refused. The answer of another guest changes nothing of
 * that.
 */
export const askAnew = async (
	change: CalendarChangeItem,
	shown: { before: string | null; after: string | null },
	writes: readonly CalendarWrite[],
	calendar: CalendarCollectionItem,
): Promise<readonly CalendarWrite[]> => {
	if (writes.some(({ kind }) => kind === "DeleteChange")) return writes;
	const stored = writes.find((write) => write.kind === "PutChange");
	const asked = stored ?? putChange(change);
	const { before, after } = shown;
	const isAnother =
		(asked.change.baseIcalData === "") !== (change.baseIcalData === "") ||
		(before !== null &&
			after !== null &&
			(await showsAnother(change, { before, after }, calendar)));
	if (!isAnother) return writes;
	return [
		...writes.filter((write) => write !== stored),
		{ ...asked, change: { ...asked.change, changeId: base36uuid() } },
	];
};
