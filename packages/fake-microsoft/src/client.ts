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
	});
