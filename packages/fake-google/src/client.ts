import type { Controls } from "./types.js";

export type * from "./types.js";

export const CONTROL_PATH = "/_control/";

const NAMES = Object.keys({
	addAccount: true,
	addCalendar: true,
	removeCalendar: true,
	nextSignIn: true,
	accessToken: true,
	endSignIn: true,
	addEvent: true,
	changeEvent: true,
	deleteEvent: true,
	expireCursors: true,
	mailServers: true,
	refuseNextLogin: true,
	sentMails: true,
	failNext: true,
	slowDown: true,
	passTime: true,
	routeReports: true,
	loseNextReport: true,
	limitReports: true,
	messages: true,
	requests: true,
	reports: true,
} satisfies Record<keyof Controls, true>);

export type FakeGoogle = {
	[Name in keyof Controls]: (
		...args: Parameters<Controls[Name]>
	) => Promise<ReturnType<Controls[Name]>>;
};

/**
 * Drives a stand-in that runs elsewhere. It needs only `fetch`, so it also works
 * inside a Worker.
 */
export const connectFakeGoogle = (origin: string): FakeGoogle => {
	const call =
		(name: string) =>
		async (...args: unknown[]) => {
			const response = await fetch(`${origin}${CONTROL_PATH}${name}`, {
				method: "POST",
				body: JSON.stringify(args),
			});
			const { result, error } = (await response.json()) as {
				result?: unknown;
				error?: string;
			};
			if (error !== undefined) throw new Error(`${name}: ${error}`);
			return result;
		};
	return Object.fromEntries(
		NAMES.map((name) => [name, call(name)]),
	) as unknown as FakeGoogle;
};
