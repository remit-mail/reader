#!/usr/bin/env node
// Takes the package of every provider out of this checkout, with the stand-ins
// and the browser specs that need them, and empties the list of the host. CI runs
// it after the install, so what is left proves that the core needs none of them:
// an import that stayed finds nothing.
import { globSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const removed = globSync(
	[
		"packages/provider-*",
		"packages/fake-*",
		"packages/e2e/*/*{google,microsoft}*",
	],
	{ cwd: root },
);
for (const path of removed) rmSync(join(root, path), { recursive: true });
writeFileSync(
	join(root, "packages/backend/src/config/provider-plugins.ts"),
	`import type { ProviderPlugin } from "@remit/mail-oauth-service";

export const providerPlugins: readonly ProviderPlugin[] = [];
`,
);
console.log(`Removed ${removed.join(", ")}`);
