import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const packages = new Set<string>();
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (/^@?[a-z]/.test(specifier) && !specifier.includes(":"))
			packages.add(specifier);
		return nextResolve(specifier, context);
	},
});

// A bundler keeps every schema of `@remit/api-zod-schemas`, used or not. One
// import of it here puts them all in the web client, and then each change to the
// API makes every open tab download the client again.
test("the modules the web client imports load no package but the enums", async () => {
	await import("./folder-role.js");
	await import("./mailbox-name.js");
	await import("./message-parts.js");
	await import("./message-settlement.js");
	await import("./sync-warning-state.js");

	assert.deepEqual([...packages], ["@remit/domain-enums"]);
});
