import type { SharedControls } from "./types.js";

export type * from "./types.js";

export const CONTROL_PATH = "/_control/";

/** The names in `SharedControls`, because a type is gone when the code runs. */
export const SHARED_CONTROLS = {
	nextSignIn: true,
	endSignIn: true,
	mailServers: true,
	refuseNextLogin: true,
	sentMails: true,
	failNext: true,
	slowDown: true,
	passTime: true,
	requests: true,
} satisfies Record<keyof SharedControls, true>;

/** The controls of a stand-in, over HTTP. */
export type Remote<Controls> = {
	[Name in keyof Controls]: Controls[Name] extends (
		...args: infer Args
	) => infer Result
		? (...args: Args) => Promise<Result>
		: never;
};

/**
 * Drives a stand-in that runs elsewhere. It needs only `fetch`, so it also works
 * inside a Worker.
 */
export const connectStandIn = <Controls>(
	origin: string,
	names: Record<keyof Controls, true>,
): Remote<Controls> => {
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
		Object.keys(names).map((name) => [name, call(name)]),
	) as Remote<Controls>;
};
