import { labelRepositoryConformance } from "@remit/data-ports/conformance";
import type { RepositoryDb } from "../db.js";
import { NotFoundError } from "../error.js";
import { randomId } from "../id.js";
import { accountConfigTable } from "../schema/i4-account-config.js";
import { labelTable } from "../schema.js";
import { createSqliteTestDb } from "../test-db-sqlite.js";
import { savedAccountConfig } from "../test-sqlite.js";
import { LabelRepo } from "./label.js";

let db: RepositoryDb;
let close: (() => Promise<void>) | undefined;

labelRepositoryConformance({
	async createRepository() {
		const opened = await createSqliteTestDb({
			accountConfigs: accountConfigTable,
			labels: labelTable,
		});
		close = opened.close;
		db = opened.db;
		return new LabelRepo(db);
	},
	teardown: async () => {
		await close?.();
	},
	makeId: () => randomId(),
	createAccountConfig: () => savedAccountConfig(db),
	isNotFoundError: (error) => error instanceof NotFoundError,
});
