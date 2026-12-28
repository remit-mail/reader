import {
	NODE_SQLITE_LIMITS,
	openSqliteDatabases,
	runDrizzleAccountConfigErase,
	runDrizzleCascadeDelete,
	type SqliteStores,
	sqliteDatabasePathsFromEnv,
	syncStores,
} from "@remit/drizzle-service";
import type { Logger } from "@remit/logger";
import { createFilesystemStorageService } from "@remit/storage-service/filesystem";
import type { DeletionCapabilities } from "./deletion-capabilities.js";

const deleteStoragePrefix = async (
	keyPrefix: string,
	log: Logger,
): Promise<void> => {
	await createFilesystemStorageService(
		process.env.STORAGE_LOCAL_PATH ?? ".remit/storage",
	).deletePrefix(keyPrefix);
	log.info({ keyPrefix }, "Storage prefix cleanup complete");
};

// The app, mail and search databases are opened once, on first use, and
// shared by every delete (the native binding loads there, hence async). Built
// lazily so a worker that never deletes does not open a database handle.
let storesPromise: Promise<SqliteStores> | undefined;

const getStores = (): Promise<SqliteStores> => {
	storesPromise ??= openSqliteDatabases(sqliteDatabasePathsFromEnv()).then(
		(databases) => syncStores(databases, NODE_SQLITE_LIMITS),
	);
	return storesPromise;
};

export const buildRelationalDeletionCapabilities =
	(): DeletionCapabilities => ({
		assertReady: async () => {},
		invalidateContent: async (contentPrefix, log) => {
			log.info(
				{ contentPrefix },
				"Content invalidation is a no-op on the relational backend; no CDN cache fronts /content",
			);
		},
		deleteStoragePrefix: (keyPrefix, log) =>
			deleteStoragePrefix(keyPrefix, log),
		cascadeDelete: async (entities, log) =>
			runDrizzleCascadeDelete(await getStores(), entities, log),
		eraseAccountConfig: async (removal, log) =>
			runDrizzleAccountConfigErase(await getStores(), removal, log),
	});
