import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const loaded = new Set<string>();
registerHooks({
	resolve(specifier, context, nextResolve) {
		loaded.add(specifier);
		return nextResolve(specifier, context);
	},
});

// A bundler keeps every schema of `@remit/api-zod-schemas`, used or not. One
// import of it here puts them all in the web client, and then each change to the
// API makes every open tab download the client again.
test("the modules the web client imports leave the API schemas out", async () => {
	await import("./account-servers.js");
	await import("./errors.js");
	await import("./folder-role.js");
	await import("./mailbox-name.js");
	await import("./message-parts.js");
	await import("./message-settlement.js");
	await import("./quoted-message.js");
	await import("./reply-envelope.js");
	await import("./sync-warning-state.js");
	await import("./text-html.js");

	assert.ok(loaded.has("@remit/domain-enums"));
	assert.ok(!loaded.has("@remit/api-zod-schemas"));
});
