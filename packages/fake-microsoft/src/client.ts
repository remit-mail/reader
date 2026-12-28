import {
	connectStandIn,
	type Remote,
	SHARED_CONTROLS,
} from "@remit/fake-provider/client";
import type { Controls } from "./types.js";

export { CONTROL_PATH } from "@remit/fake-provider/client";
export type * from "./types.js";

export type FakeMicrosoft = Remote<Controls>;

/**
 * Drives a stand-in that runs elsewhere. It needs only `fetch`, so it also works
 * inside a Worker.
 */
export const connectFakeMicrosoft = (origin: string): FakeMicrosoft =>
	connectStandIn<Controls>(origin, {
		...SHARED_CONTROLS,
		addAccount: true,
		switchServer: true,
		saveSentCopies: true,
		addCalendar: true,
		removeCalendar: true,
		moveTo: true,
		accessToken: true,
		addEvent: true,
		changeEvent: true,
		deleteEvent: true,
		event: true,
		events: true,
		removeDeclined: true,
		wholeDaysInTheirZone: true,
		routeReports: true,
		loseNextReport: true,
		messages: true,
		reports: true,
	});

/** The id of one date of a series here. At Microsoft nobody can make that up. */
export const occurrenceOf = (seriesId: string, date: string): string =>
	`${seriesId}.${date}`;
