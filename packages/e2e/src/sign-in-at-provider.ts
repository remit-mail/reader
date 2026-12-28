import type { ApiClient } from "./api.js";
import { baseUrl } from "./env.js";

/** The address that the worker asks a provider to call (`npm-scripts/e2e-dev-up.sh`). */
export const PUBLIC_ORIGIN = "https://remit.test";

/**
 * Signs in at a provider as a browser does: over its page and back to the app with
 * the cookie of the start. Answers where the app sends the browser last.
 */
export const signInAtProvider = async (
	api: ApiClient,
	provider: string,
	email: string,
	services: string[],
): Promise<URLSearchParams> => {
	const start = await api.request("POST", `/accounts/oauth/${provider}/start`, {
		email,
		services,
	});
	const { authorizationUrl } = (await start.json()) as {
		authorizationUrl: string;
	};
	const consented = await fetch(authorizationUrl, { redirect: "manual" });
	const back = new URL(consented.headers.get("location") ?? "");
	const finished = await fetch(`${baseUrl}${back.pathname}${back.search}`, {
		redirect: "manual",
		headers: {
			cookie: start.headers
				.getSetCookie()
				.map((cookie) => cookie.split(";")[0])
				.join("; "),
		},
	});
	return new URL(finished.headers.get("location") ?? "").searchParams;
};
