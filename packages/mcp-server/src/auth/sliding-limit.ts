import type { BetterAuthOptions } from "better-auth";

type RateLimitStorage = NonNullable<
	NonNullable<BetterAuthOptions["rateLimit"]>["customStorage"]
>;

const MAX_KEYS = 100_000;

/**
 * Allows `max` requests in any `window`. The store of better-auth starts to count
 * again only after a whole window without a request. A command line that waits for
 * an approval asks every five seconds, so there it ran into the limit however far
 * it stayed under it.
 */
export const slidingLimit = (): RateLimitStorage => {
	const allowed = new Map<string, { times: number[]; expiresAt: number }>();
	return {
		consume: async (key, { window, max }) => {
			const now = Date.now();
			const windowMs = window * 1000;
			for (const [other, { expiresAt }] of allowed) {
				if (expiresAt <= now) allowed.delete(other);
			}
			const times = (allowed.get(key)?.times ?? []).filter(
				(time) => time + windowMs > now,
			);
			const [oldest] = times;
			if (oldest !== undefined && times.length >= max) {
				return {
					allowed: false,
					retryAfter: Math.ceil((oldest + windowMs - now) / 1000),
				};
			}
			// Behind the others, so that the first one is the longest unused.
			allowed.delete(key);
			allowed.set(key, { times: [...times, now], expiresAt: now + windowMs });
			if (allowed.size > MAX_KEYS) {
				const [unused] = allowed.keys();
				if (unused !== undefined) allowed.delete(unused);
			}
			return { allowed: true, retryAfter: null };
		},
	};
};
