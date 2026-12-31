import type { Page } from "@playwright/test";

/** The addresses of the mail that a page reads from now on, files included. */
export const watchReads = (page: Page): Set<string> => {
	const addresses = new Set<string>();
	page.on("response", (response) => {
		const { pathname } = new URL(response.url());
		if (
			response.request().method() === "GET" &&
			response.status() === 200 &&
			/^\/(api\/(?!auth\/)|content\/)/.test(pathname)
		)
			addresses.add(response.url());
	});
	return addresses;
};

/** Those that the browser still holds a copy of. It asks no server. */
export const stillKept = (
	page: Page,
	addresses: Set<string>,
): Promise<string[]> =>
	page.evaluate(
		async (urls) => {
			const kept: string[] = [];
			for (const url of urls) {
				const copy = await fetch(url, {
					cache: "only-if-cached",
					mode: "same-origin",
				}).catch(() => undefined);
				if (copy?.ok) kept.push(new URL(url).pathname);
			}
			return kept;
		},
		[...addresses],
	);
