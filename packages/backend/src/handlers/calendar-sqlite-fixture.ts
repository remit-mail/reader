import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createShippedSqliteFiles } from "@remit/drizzle-service/test-sqlite";
import type { ProviderList } from "@remit/mail-oauth-service";
import { testApiConfig } from "../config/test-config.js";
import { buildSqliteClient } from "../service/compose-sqlite.js";
import type { RemitClient } from "../service/data-client.js";

/**
 * A handler test's store: the backend's own SQLite composition, over the DDL a
 * self-host deployment actually runs.
 *
 * The migrations are applied rather than pushed from the drizzle table objects,
 * so a handler test exercises the shipped column shapes. The client is built by
 * `compose-sqlite.ts`, the composition root a self-host process boots, so
 * nothing here is a second wiring that could drift from the one that ships.
 *
 * One per test file: every row is scoped by account config, so a test that
 * mints its own account config sees only what it wrote.
 */
export const createCalendarSqliteClient = async (
	providers: ProviderList = testApiConfig().providers,
): Promise<{
	client: RemitClient;
	cleanup: () => void;
}> => {
	const directory = mkdtempSync(join(tmpdir(), "remit-calendar-handlers-"));
	createShippedSqliteFiles(directory);
	return {
		client: await buildSqliteClient(
			{
				get: async () => ({ value: { state: "None" }, source: "Config" }),
				put: async () => {},
				delete: async () => {},
			},
			[{ name: "Inline", thresholds: { state: "Unset" } }],
			providers,
		),
		cleanup: () => rmSync(directory, { recursive: true, force: true }),
	};
};
