import type { CallOutcome } from "./types.js";

/** The calls that a provider makes, to say that something changed. */
export class Calls {
	readonly #routes = new Map<string, string>();
	readonly #closing = new AbortController();

	/** A provider only calls `https`. This sends those of one origin to a local server. */
	route(origin: string, to: string) {
		this.#routes.set(new URL(origin).origin, to);
	}

	async post(
		{ origin, pathname, search }: URL,
		request: { headers: Record<string, string>; body?: string },
	): Promise<{ outcome: CallOutcome; text: string; type: string }> {
		const nothing = { text: "", type: "" };
		const to = this.#routes.get(origin);
		if (to === undefined) return { outcome: "NoRoute", ...nothing };
		return fetch(new URL(`${pathname}${search}`, to), {
			...request,
			method: "POST",
			redirect: "manual",
			signal: this.#closing.signal,
		}).then(
			async (response) => ({
				outcome: response.status,
				text: await response.text(),
				type: response.headers.get("content-type") ?? "",
			}),
			() => ({ outcome: "Unreachable", ...nothing }),
		);
	}

	close() {
		this.#closing.abort();
	}
}
