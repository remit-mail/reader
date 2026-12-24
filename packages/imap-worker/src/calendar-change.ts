import {
	type CalendarResult,
	type EventPart,
	withoutGuests,
	withProviderFieldsOf,
} from "@remit/calendar-service";
import type { CalendarChangeItem, CalendarWrite } from "@remit/data-ports";
import {
	deriveCalendarWriteId,
	deriveCalendarWriter,
} from "@remit/data-ports/id";
import { CalendarChangeKind } from "@remit/domain-enums";
import type { RemotePart } from "@remit/mail-oauth-service";

/** Stores an open change with another state of it. */
export const putChange = ({
	accountId: _,
	createdAt: __,
	updatedAt: ___,
	...change
}: CalendarChangeItem): CalendarWrite => ({ kind: "PutChange", change });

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
		return {
			parts: [
				...parts.filter((part) => part !== last),
				{ ...theirs, state: "Present" },
			],
			writes:
				baseIcalData === "" ? [] : [putChange({ ...change, baseIcalData: "" })],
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
