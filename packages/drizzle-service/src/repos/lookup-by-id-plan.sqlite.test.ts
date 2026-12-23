import { after, describe, test } from "node:test";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import { createSqliteRepositories } from "../sqlite-repositories.js";
import { createTestDb } from "../test-db.js";
import {
	assertPlanSearches,
	queryPlan,
	statementsIssuedDuring,
} from "../test-query-plan.js";
import { createShippedSqliteDb, sharedDatabases } from "../test-sqlite.js";
import { messageObjectsInMemory } from "./message-objects.js";

// The self-hosted migrations hold an index the shared schema does not, so a plan
// that is right on one can be wrong on the other. A Cloudflare tenant is migrated
// from the shared schema.
const SCHEMAS = [
	["the shared schema", await createTestDb()],
	["the self-hosted migrations", createShippedSqliteDb()],
] as const;

for (const [schema, { db, sqlite, immediate, close }] of SCHEMAS) {
	describe(`lookups of a few rows by id on ${schema}`, () => {
		after(close);
		const { address, mailbox, messageLabel } = createSqliteRepositories(
			sharedDatabases({ db, immediate }),
			NODE_SQLITE_LIMITS,
			messageObjectsInMemory(),
		);

		for (const [name, index, run] of [
			[
				"getAddress",
				"sqlite_autoindex_address_1",
				() => address.getAddress("config", ["a", "b"]),
			],
			[
				"deleteManyAddresses",
				"sqlite_autoindex_address_1",
				() => address.deleteManyAddresses("config", ["a", "b"]),
			],
			[
				"mailbox get",
				"sqlite_autoindex_mailbox_1",
				() => mailbox.get("account", ["a", "b"]),
			],
			[
				"listByMessageIds",
				"message_label_by_message_id",
				() => messageLabel.listByMessageIds(["a", "b"]),
			],
		] as const) {
			test(`${name} searches ${index}`, async () => {
				const plan = queryPlan(sqlite, await statementsIssuedDuring(run));
				assertPlanSearches(
					plan.filter((detail) => !detail.includes("json_each")),
					index,
				);
			});
		}
	});
}
