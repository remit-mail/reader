/**
 * Counting what the app asks the server for, so a flow can say in plain numbers
 * how much one step may cost.
 */
import { expect, type Page, type Request } from "@playwright/test";

/** How often each address may be asked in one step, by `<method> <address>`. */
export type HighestCounts = Readonly<Record<string, number>>;

/** The regular question whether there is new mail. It comes back by the clock. */
const REGULAR = /^\/accounts\/\{id\}\/sync(\/status)?$/;

const STORED_ID = /\b[a-z0-9]{25}\b/g;

/** One address for every folder, mail or conversation. A count is its own. */
const addressOf = (request: Request): string | undefined => {
	const { pathname, searchParams } = new URL(request.url());
	if (!pathname.startsWith("/api/")) return undefined;
	const path = pathname.slice("/api".length).replace(STORED_ID, "{id}");
	if (REGULAR.test(path)) return undefined;
	const counts = searchParams.get("results") === "false" ? " (count)" : "";
	return `${request.method()} ${path}${counts}`;
};

export interface RequestCount {
	/**
	 * Run one step of a person and hold what the app asked for against `highest`.
	 * The step ends by waiting for what it brings on the screen. An address that
	 * `highest` leaves out may not be asked at all.
	 */
	during(
		what: string,
		highest: HighestCounts,
		step: () => Promise<void>,
	): Promise<void>;
}

export const countRequests = (page: Page): RequestCount => {
	const open = new Set<Request>();
	let asked: Record<string, number> = {};
	page.on("request", (request) => {
		const address = addressOf(request);
		if (!address) return;
		open.add(request);
		asked[address] = (asked[address] ?? 0) + 1;
	});
	page.on("requestfinished", (request) => open.delete(request));
	page.on("requestfailed", (request) => open.delete(request));

	const answered = (): Promise<void> =>
		expect.poll(() => [...open].map(addressOf)).toEqual([]);

	return {
		during: async (what, highest, step) => {
			await answered();
			asked = {};
			await step();
			await answered();
			const tooOften = Object.fromEntries(
				Object.entries(asked).filter(
					([address, times]) => times > (highest[address] ?? 0),
				),
			);
			expect(tooOften, `asked too often: ${what}`).toEqual({});
		},
	};
};
