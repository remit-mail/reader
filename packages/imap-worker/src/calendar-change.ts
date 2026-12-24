import { type EventPart, withoutGuests } from "@remit/calendar-service";
import type { CalendarChangeItem, CalendarWrite } from "@remit/data-ports";
import { deriveCalendarWriteId } from "@remit/data-ports/id";
import { CalendarChangeKind } from "@remit/domain-enums";
import type { RemotePart } from "@remit/mail-oauth-service";

/** Stores an open change with another state of it. */
export const putChange = ({
	accountId: _,
	createdAt: __,
	updatedAt: ___,
	...change
}: CalendarChangeItem): CalendarWrite => ({ kind: "PutChange", change });

/** A new event goes in without its guests, so a repeat of it can't mail anybody. */
export const withoutGuestsOf = async (icalData: string): Promise<string> => {
	const text = await withoutGuests(icalData);
	if (!text.ok) {
		throw new Error(`a stored change can't be read: ${text.error.code}`);
	}
	return text.value;
};

/**
 * What the write of this change said that landed on the part, also when somebody
 * changed the event since. Null when remit's last write there is of another
 * change. A change can have no attempt and still have landed: the database was
 * put back to an earlier moment then.
 */
export const landedTextOf = async (
	{ attempt, changeId, icalData }: CalendarChangeItem,
	{ writtenBy }: RemotePart,
): Promise<string | null> => {
	if (writtenBy === "") return null;
	if (writtenBy === attempt?.writeId) return attempt.icalData;
	if (icalData === "") return null;
	for (const text of [icalData, await withoutGuestsOf(icalData)]) {
		if (writtenBy === deriveCalendarWriteId(changeId, text)) return text;
	}
	return null;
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
	const landed = last && isIts(last) ? await landedTextOf(change, last) : null;
	if (landed !== null && landed === icalData) return { parts, writes: [done] };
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
	if (landed !== null && landed !== baseIcalData) {
		const { attempt: _, ...rest } = change;
		return { parts, writes: [putChange({ ...rest, baseIcalData: landed })] };
	}
	const isBack = last && isIts(last) && baseIcalData === "";
	return {
		parts,
		writes: isBack
			? [putChange({ ...change, baseIcalData: last.icalData })]
			: [],
	};
};
