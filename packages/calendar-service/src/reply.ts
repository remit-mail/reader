import type { ICalendarStore } from "@remit/data-ports";
import {
	CalendarInviteMethod,
	CalendarSource,
	RecurrenceScope,
} from "@remit/domain-enums";
import ICAL from "ical.js";
import { CALENDAR_PRODID } from "./build.js";
import { overridesBySlot } from "./expand.js";
import {
	type ParsedCalendar,
	parseCalendar,
	parseReply,
	serializeCalendar,
} from "./parse.js";
import {
	attendeeLineOf,
	calendarAddressOf,
	organizerOf,
	selfAddressSet,
} from "./participation.js";

/**
 * Where the organizer's copy keeps the DTSTAMP of the reply it last applied for
 * a guest, so a reply that arrives late cannot undo a newer one.
 */
export const APPLIED_REPLY_STAMP = "x-remit-reply-stamp";

/** What looking an event up in one calendar costs. */
const LOOKUP_WORK = 1_000;

import { readString } from "./project.js";
import { prepareCalendarObject } from "./put.js";
import { applyScopedUpdate } from "./scope.js";
import { inviteMethodOf } from "./suggest.js";
import { resolveTime, tzidOf } from "./time.js";
import { CalendarWork, EventRefused } from "./work.js";

/** A reply's place in the order replies are applied in. */
export interface ReplyRevision {
	sequence: number;
	/** The reply's DTSTAMP, UTC basic form (`20261103T120000Z`), or `""`. */
	stamp: string;
}

/**
 * Whether a reply overtakes the answer the organizer's copy already holds
 * (RFC 5546 2.1.5): a reply to an older revision of the event is stale, and of
 * two replies to the same revision the later DTSTAMP wins.
 */
export const replyOvertakes = (
	stored: ReplyRevision,
	reply: ReplyRevision,
): boolean => {
	if (reply.sequence < stored.sequence) return false;
	if (stored.stamp === "") return true;
	return reply.stamp > stored.stamp;
};

export type RecordCalendarReplyOutcome =
	| "Recorded"
	| "NotAReply"
	| "OwnInvitation"
	| "Unreadable"
	| "NotOrganized"
	| "Stale";

export interface RecordCalendarReplyInput {
	accountConfigId: string;
	/** The `text/calendar` part as it arrived. */
	icalData: string;
	/** The addresses of the account config's accounts. */
	selfAddresses: readonly string[];
	/** The work every calendar part of one message shares. */
	work?: CalendarWork;
}

const sequenceOf = (component: ICAL.Component): number => {
	const value = component.getFirstPropertyValue("sequence");
	return typeof value === "number" ? value : 0;
};

/** The DTSTAMP of a guest's own bytes, refused when ical.js can't read it. */
const stampOf = (component: ICAL.Component): string => {
	try {
		const value = component.getFirstPropertyValue("dtstamp");
		return value instanceof ICAL.Time
			? value.convertToZone(ICAL.Timezone.utcTimezone).toICALString()
			: "";
	} catch {
		throw new EventRefused();
	}
};

/** Which date of its series a VEVENT is, as the store keeps it. Empty when it is no such date. */
export const recurrenceSlotOf = (
	component: ICAL.Component,
	collectionTimezone: string,
): string => {
	const value = component.getFirstPropertyValue("recurrence-id");
	if (!(value instanceof ICAL.Time)) return "";
	return resolveTime(
		value,
		tzidOf(component.getFirstProperty("recurrence-id")),
		collectionTimezone,
	).isoUtc;
};

/**
 * The organizer's VEVENTs one reply VEVENT answers: the override for its
 * RECURRENCE-ID, made when the series has none yet, or every VEVENT when the
 * reply answers the series. A reply to an occurrence the series doesn't have
 * answers none.
 */
const targetsOf = async (
	stored: ParsedCalendar,
	collectionTimezone: string,
	slot: string,
	work: CalendarWork,
): Promise<{ calendar: ParsedCalendar; targets: ICAL.Component[] }> => {
	if (slot === "") {
		return { calendar: stored, targets: [stored.master, ...stored.overrides] };
	}
	const existing = overridesBySlot(stored, collectionTimezone).get(slot);
	if (existing) return { calendar: stored, targets: [existing] };
	const written = await applyScopedUpdate(
		stored,
		collectionTimezone,
		{ scope: RecurrenceScope.This, recurrenceId: slot, followingUid: "" },
		{},
	);
	if (!written.ok) {
		const { code } = written.error;
		if (code !== "UnknownOccurrence" && code !== "NotRecurring") {
			throw new EventRefused();
		}
		return { calendar: stored, targets: [] };
	}
	if (written.value.kind !== "Replace") {
		throw new Error(
			`a reply to ${slot} resolved to a ${written.value.kind} rather than an override`,
		);
	}
	const reparsed = await parseCalendar(written.value.icalData, work);
	if (!reparsed.ok) throw new EventRefused();
	const override = overridesBySlot(reparsed.value, collectionTimezone).get(
		slot,
	);
	return { calendar: reparsed.value, targets: override ? [override] : [] };
};

/**
 * Applies a guest's `METHOD:REPLY` to the event the reader organizes.
 *
 * The write is local: the organizer's copy is the calendar row, and it goes
 * through the single write path so the guest's answer reaches the occurrence
 * index too. Nothing is sent back. A reply the reader does not organize, or
 * one older than the answer already held, changes nothing. Neither does an
 * invitation. It is the reader's own when they organize it and this program
 * wrote it, or a calendar holds the event at that revision or a later one. A
 * cancellation of theirs always is.
 */
export const recordCalendarReply = (
	store: ICalendarStore,
	input: RecordCalendarReplyInput,
): Promise<RecordCalendarReplyOutcome> =>
	applyReply(store, input, input.work ?? new CalendarWork()).catch(
		(error: unknown) => {
			if (error instanceof EventRefused) return "Unreadable";
			throw error;
		},
	);

const applyReply = async (
	store: ICalendarStore,
	input: RecordCalendarReplyInput,
	work: CalendarWork,
): Promise<RecordCalendarReplyOutcome> => {
	const reply = await parseReply(input.icalData, work);
	if (!reply.ok) return "Unreadable";
	const self = selfAddressSet(input.selfAddresses);
	const method = inviteMethodOf(reply.value.component);
	const isReply = method === CalendarInviteMethod.Reply;
	if (!isReply) {
		// A guest's counter-proposal names the reader as the organizer too.
		if (
			method === CalendarInviteMethod.Counter ||
			!self.has(organizerOf(reply.value.master))
		) {
			return "NotAReply";
		}
		// The event may be gone already, or go on without the guest it was sent to.
		if (
			method === CalendarInviteMethod.Cancel ||
			(method === CalendarInviteMethod.Request &&
				readString(reply.value.component, "prodid") === CALENDAR_PRODID)
		) {
			return "OwnInvitation";
		}
	}

	const collections = await store.repos.calendarCollection.listByAccountConfig(
		input.accountConfigId,
	);
	for (const collection of collections) {
		// The provider takes this answer itself, and the next read brings it.
		if (isReply && collection.source === CalendarSource.Connected) continue;
		work.spend(LOOKUP_WORK);
		const object = await store.repos.calendarObject.findByUid(
			collection.calendarId,
			reply.value.uid,
		);
		if (!object) continue;
		if (!isReply) {
			if (object.sequence < sequenceOf(reply.value.master)) continue;
			return "OwnInvitation";
		}
		const stored = await parseCalendar(object.icalData, work);
		if (!stored.ok) return "Unreadable";
		if (!self.has(organizerOf(stored.value.master))) return "NotOrganized";

		let calendar = stored.value;
		let changed = false;
		for (const answered of [reply.value.master, ...reply.value.overrides]) {
			const revision = {
				sequence: sequenceOf(answered),
				stamp: stampOf(answered),
			};
			const found = await targetsOf(
				calendar,
				collection.timezone,
				recurrenceSlotOf(answered, collection.timezone),
				work,
			);
			calendar = found.calendar;
			for (const line of answered.getAllProperties("attendee")) {
				const guest = calendarAddressOf(line.getFirstValue());
				const partstat = line.getParameter("partstat");
				if (typeof partstat !== "string") continue;
				for (const target of found.targets) {
					work.spend(target.jCal[1].length);
					const own = attendeeLineOf(target, guest);
					if (!own) continue;
					const heldStamp = own.getParameter(APPLIED_REPLY_STAMP);
					const held = {
						sequence: sequenceOf(target),
						stamp: typeof heldStamp === "string" ? heldStamp : "",
					};
					if (!replyOvertakes(held, revision)) continue;
					own.setParameter("partstat", partstat.toUpperCase());
					own.removeParameter("rsvp");
					if (revision.stamp !== "") {
						own.setParameter(APPLIED_REPLY_STAMP, revision.stamp);
					}
					changed = true;
				}
			}
		}
		if (!changed) return "Stale";

		const write = await prepareCalendarObject(
			collection,
			{
				accountConfigId: input.accountConfigId,
				calendarId: collection.calendarId,
				resourceName: object.resourceName,
				icalData: serializeCalendar(calendar.component),
			},
			work,
		);
		if (!write.ok) return "Unreadable";
		// Conditional on the version the reply was applied to. An edit that
		// landed meanwhile is a conflict: the write is refused loudly, the
		// body-sync job fails, and the queue's redelivery applies the reply to
		// the event as it now stands.
		const report = await store.commit([
			{ ...write.value, kind: "ReprojectObject", readEtag: object.etag },
		]);
		if (report.staleReprojections.length > 0) {
			throw new Error(
				`${object.calendarObjectId} changed while a guest's reply was applied to it`,
			);
		}
		return "Recorded";
	}
	return isReply ? "NotOrganized" : "NotAReply";
};
