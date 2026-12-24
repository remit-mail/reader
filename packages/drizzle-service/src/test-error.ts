import { hasInChain } from "./error.js";

/** An `assert.rejects` check that matches the driver error drizzle carries on `.cause`. */
export const failedWith =
	(pattern: RegExp) =>
	(error: unknown): boolean =>
		hasInChain(error, ({ message }) => pattern.test(message));
