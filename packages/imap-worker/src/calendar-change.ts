import {
	type CalendarResult,
	withoutGuests,
	withProviderFieldsOf,
} from "@remit/calendar-service";
import type {
	CalendarChangeItem,
	PutCalendarChangeWrite,
} from "@remit/data-ports";
import { deriveCalendarWriter } from "@remit/data-ports/id";
import { CalendarChangeState } from "@remit/domain-enums";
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

/** What stays of a change that didn't get there: the message for the person. */
export const asPutBack = (
	{ attempt: _, ...change }: CalendarChangeItem,
	reason: string,
): CalendarChangeItem => ({
	...change,
	state: CalendarChangeState.PutBack,
	reason,
});

const readable = (text: CalendarResult<string>): string => {
	if (text.ok) return text.value;
	throw new Error(`a stored change can't be read: ${text.error.code}`);
};

/** A new event goes in without its guests, so a repeat of it can't mail anybody. */
export const withoutGuestsOf = async (icalData: string): Promise<string> =>
	readable(await withoutGuests(icalData));

/**
 * The write of this change that landed on the part, also when somebody changed
 * the event since. Null when the last write of this account there is another one.
 */
export const landedOn = async (
	{ accountId, attempt, icalData: mine }: CalendarChangeItem,
	{ writtenBy, icalData }: RemotePart,
): Promise<{
	/** Nothing of the change is left to send. */
	isWhole: boolean;
	/** What the rest of the change starts from. It holds the id of the write. */
	baseIcalData: string;
} | null> => {
	if (
		!attempt ||
		writtenBy[deriveCalendarWriter(accountId)] !== attempt.writeId
	) {
		return null;
	}
	const text = attempt.icalData;
	return {
		isWhole: text === mine,
		baseIcalData: text && readable(await withProviderFieldsOf(text, icalData)),
	};
};
