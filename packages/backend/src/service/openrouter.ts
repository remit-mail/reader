import type { ConnectOpenRouterInput } from "@remit/api-openapi-types";
import { logger } from "@remit/logger";

const KEYS_URL = "https://openrouter.ai/api/v1/auth/keys";
const TIMEOUT_MS = 10_000;

type OpenRouterExchange =
	| { ok: true; key: string }
	| { ok: false; error: { code: string; message: string } };

const REFUSED = {
	code: "OpenRouterRefused",
	message: "OpenRouter didn't accept this sign-in",
};
const UNREACHABLE = {
	code: "OpenRouterUnreachable",
	message: "OpenRouter gave no key",
};

const failed = (
	error: typeof REFUSED,
	why: { status: number } | { errorName: string },
): OpenRouterExchange => {
	logger.warn(why, "OpenRouter gave no key for a sign-in");
	return { ok: false, error };
};

/**
 * Swaps the code of a sign-in for a key. No error message is logged: the one
 * for an answer that isn't JSON quotes that answer, and so the key.
 */
export const exchangeOpenRouterCode = async ({
	code,
	codeVerifier,
}: ConnectOpenRouterInput): Promise<OpenRouterExchange> => {
	const response = await fetch(KEYS_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			code,
			code_verifier: codeVerifier,
			code_challenge_method: "S256",
		}),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	}).catch((error: Error) => error);
	if (response instanceof Error) {
		return failed(UNREACHABLE, { errorName: response.name });
	}
	const { status } = response;
	if (status >= 400 && status < 500) {
		void response.body?.cancel();
		return failed(REFUSED, { status });
	}
	const answer: { key?: unknown } | null = await response
		.json()
		.catch(() => null);
	const key = typeof answer?.key === "string" ? answer.key.trim() : "";
	if (!response.ok || key === "") return failed(UNREACHABLE, { status });
	return { ok: true, key };
};
