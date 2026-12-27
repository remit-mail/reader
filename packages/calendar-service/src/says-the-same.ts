import { RecurrenceScope } from "@remit/domain-enums";
import type ICAL from "ical.js";
import { overridesBySlot } from "./expand.js";
import { type ParsedCalendar, parseReply } from "./parse.js";
import { APPLIED_REPLY_STAMP } from "./reply.js";
import { parsedOrThrow } from "./scheduling.js";
import { applyScopedUpdate } from "./scope.js";

const REVISION = new Set(["method", "prodid", "dtstamp", "sequence"]);
const ANSWER = new Set(["partstat", "rsvp", APPLIED_REPLY_STAMP]);

const sayingOf = (component: ICAL.Component): string =>
	JSON.stringify([
		component.name,
		component
			.getAllProperties()
			.filter((property) => !REVISION.has(property.name))
			.map((property) => {
				const [name, parameters, ...rest] = property.toJSON();
				const said = Object.entries(parameters)
					.filter(([key]) => name !== "attendee" || !ANSWER.has(key))
					.sort();
				return JSON.stringify([name, said, ...rest]);
			})
			.sort(),
		component.getAllSubcomponents().map(sayingOf).sort(),
	]);

/** Writes the dates that only `other` holds on their own, as the series has them. */
const withDatesOf = async (
	calendar: ParsedCalendar,
	other: ParsedCalendar,
	collectionTimezone: string,
): Promise<ParsedCalendar> => {
	let written = calendar;
	for (const slot of overridesBySlot(other, collectionTimezone).keys()) {
		if (overridesBySlot(written, collectionTimezone).has(slot)) continue;
		const added = await applyScopedUpdate(
			written,
			collectionTimezone,
			{ scope: RecurrenceScope.This, recurrenceId: slot, followingUid: "" },
			{},
		);
		if (!added.ok || added.value.kind !== "Replace") return written;
		written = await parsedOrThrow(added.value.icalData);
	}
	return written;
};

/**
 * Whether two resources tell a guest the same about an event. The order of the
 * lines doesn't count, nor when, by which program and as which revision they
 * were written, nor what the guests answered. An answer to one date holds that
 * date on its own, which says nothing new either.
 */
export const saysTheSame = async (
	one: string,
	other: string,
	collectionTimezone: string,
): Promise<boolean> => {
	const first = await parsedOrThrow(one);
	const second = await parsedOrThrow(other);
	const [left, right] = [
		await withDatesOf(first, second, collectionTimezone),
		await withDatesOf(second, first, collectionTimezone),
	];
	return sayingOf(left.component) === sayingOf(right.component);
};

const subjectOf = async (icalData: string) => {
	const read = await parseReply(icalData);
	if (!read.ok) {
		throw new Error(
			`a message this server wrote no longer parses: ${read.error.message}`,
		);
	}
	const { uid, master } = read.value;
	return { uid, date: master.getFirstProperty("recurrence-id") };
};

/**
 * The event a message is about, or the one date of it, as a text to compare. An
 * answer to one date carries that date alone, and so does its cancellation.
 */
export const messageSubjectOf = async (icalData: string): Promise<string> => {
	const { uid, date } = await subjectOf(icalData);
	return JSON.stringify([uid, date?.toJSON() ?? null]);
};

export const isAboutOneDate = async (icalData: string): Promise<boolean> =>
	Boolean((await subjectOf(icalData)).date);
