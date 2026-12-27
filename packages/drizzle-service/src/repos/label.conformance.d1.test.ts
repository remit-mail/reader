import { labelRepositoryConformance } from "@remit/data-ports/conformance";
import type { RepositoryDb } from "../db.js";
import { NotFoundError } from "../error.js";
import { randomId } from "../id.js";
import { openD1TestStores } from "../test-d1.js";
import { savedAccountConfig } from "../test-sqlite.js";
import { LabelRepo } from "./label.js";

let db: RepositoryDb;
let close: (() => Promise<void>) | undefined;

labelRepositoryConformance({
	async createRepository() {
		const opened = await openD1TestStores();
		close = opened.close;
		db = opened.stores.app.db;
		return new LabelRepo(db);
	},
	teardown: async () => {
		await close?.();
	},
	makeId: () => randomId(),
	createAccountConfig: () => savedAccountConfig(db),
	isNotFoundError: (error) => error instanceof NotFoundError,
});
