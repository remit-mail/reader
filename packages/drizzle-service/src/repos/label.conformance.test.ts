import { labelRepositoryConformance } from "@remit/data-ports/conformance";
import type { RepositoryDb } from "../db.js";
import { NotFoundError } from "../error.js";
import { createTestDb, randomId } from "../test-db.js";
import { accountConfigIn } from "../test-stores.js";
import { LabelRepo } from "./label.js";

let db: RepositoryDb;
let close: (() => Promise<void>) | undefined;

labelRepositoryConformance({
	async createRepository() {
		const opened = await createTestDb();
		close = opened.close;
		db = opened.db;
		return new LabelRepo(db);
	},
	teardown: async () => {
		await close?.();
	},
	makeId: () => randomId(),
	createAccountConfig: () => accountConfigIn(db),
	isNotFoundError: (error) => error instanceof NotFoundError,
});
