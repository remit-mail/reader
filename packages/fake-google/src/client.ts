import {
	connectStandIn,
	type Remote,
	SHARED_CONTROLS,
} from "@remit/fake-provider/client";
import type { Controls } from "./types.js";

export { CONTROL_PATH } from "@remit/fake-provider/client";
export type * from "./types.js";

export type FakeGoogle = Remote<Controls>;

/**
 * Drives a stand-in that runs elsewhere. It needs only `fetch`, so it also works
 * inside a Worker.
 */
export const connectFakeGoogle = (origin: string): FakeGoogle =>
	connectStandIn<Controls>(origin, {
		...SHARED_CONTROLS,
		addAccount: true,
		addCalendar: true,
		removeCalendar: true,
		accessToken: true,
		addEvent: true,
		changeEvent: true,
		deleteEvent: true,
		expireCursors: true,
		routeReports: true,
		loseNextReport: true,
		limitReports: true,
		messages: true,
		reports: true,
	});
