import { Readable } from "node:stream";
import { base36uuid } from "@remit/data-ports/id";
import type { Logger } from "@remit/logger";
import type { StorageService } from "@remit/storage-service";
import type { CascadeServices } from "../cascade.js";
import type { AccountExportEvent } from "../events.js";
import { mailPagesOf } from "../mail-pages.js";
import { type ContentsStore, type ZipFile, zipOf } from "../zip.js";

const THIRTY_DAYS_MILLIS = 30 * 24 * 60 * 60 * 1000;

export interface ProcessAccountExportDeps {
	services: CascadeServices;
	storageService: StorageService;
}

async function* storedMail(
	accountConfigId: string,
	{ services, storageService }: ProcessAccountExportDeps,
	log: Logger,
): AsyncGenerator<ZipFile> {
	const accounts =
		await services.accountService.listAllByAccountConfig(accountConfigId);
	const accountIds = accounts.map(({ accountId }) => accountId);
	let entryCount = 0;

	for await (const page of mailPagesOf(services, accountIds)) {
		for (const { accountId, mailboxPath, messageId } of page) {
			const body = await storageService.retrieveMessageBodyStream(
				accountConfigId,
				accountId,
				messageId,
			);
			if (!body) {
				log.info(
					{ accountConfigId, messageId },
					"No raw body for message, skipping",
				);
				continue;
			}
			yield {
				name: `accounts/${accountId}/${mailboxPath}/${messageId}.eml`.replace(
					/[\\/]+/g,
					"/",
				),
				body,
			};
			entryCount += 1;
		}
	}
	log.info({ accountConfigId, entryCount }, "Read every mail for the export");
}

/** Store what `archive` makes, and end its reads whichever way that goes. */
const storeArchive = async (
	archive: Readable,
	store: (archive: Readable) => Promise<string>,
): Promise<string> => {
	const closed = new Promise((resolve) => archive.once("close", resolve));
	return store(archive).finally(() => {
		archive.destroy();
		return closed;
	});
};

const accountConfigLive = async (
	services: CascadeServices,
	accountConfigId: string,
): Promise<boolean> => {
	const [accountConfig] = await services.accountConfigService.get([
		accountConfigId,
	]);
	return accountConfig !== undefined && accountConfig.deletedAt === undefined;
};

/**
 * The queue can deliver one job twice, also while the first run is still busy.
 * Nothing shows whether that run is alive or broke off, so the second makes the
 * copy as well. Each writes an archive of its own, the first to finish makes the
 * request `Ready`, and from then on neither the request nor its archive changes.
 */
export const processAccountExport = async (
	event: AccountExportEvent,
	log: Logger,
	deps: ProcessAccountExportDeps,
): Promise<void> => {
	const { services, storageService } = deps;
	const { accountConfigId, accountExportRequestId } = event;
	const { accountExportRequestService } = services;

	if (!(await accountConfigLive(services, accountConfigId))) {
		log.info(
			{ accountConfigId, accountExportRequestId },
			"Account config is being deleted; export skipped",
		);
		return;
	}
	const started = await accountExportRequestService.update(
		accountExportRequestId,
		{ state: "Processing" },
	);
	if (started.state === "Ready") {
		log.info(
			{ accountConfigId, accountExportRequestId },
			"Export is ready already; second delivery skipped",
		);
		return;
	}
	const archiveId = `${accountExportRequestId}-${base36uuid()}`;
	log.info(
		{ accountConfigId, accountExportRequestId },
		"Export processing started",
	);

	// Pieces of the archive's table of contents, stored next to it until its end.
	const contentsIds: string[] = [];
	const contents: ContentsStore = {
		write: async (piece, bytes) => {
			contentsIds[piece] = `${archiveId}-contents-${piece}`;
			await storageService.storeExportArchiveStream(
				accountConfigId,
				contentsIds[piece],
				Readable.from([bytes]),
			);
		},
		read: (piece) =>
			storageService.retrieveExportArchiveStream(
				accountConfigId,
				contentsIds[piece],
			),
	};
	const removeAll = async (archiveIds: readonly string[]): Promise<void> => {
		for (const id of archiveIds) {
			await storageService.deleteExportArchive(accountConfigId, id);
		}
	};
	const removeArchive = (): Promise<void> =>
		removeAll([archiveId, ...contentsIds]);

	const fail = async (
		error: unknown,
		remove: () => Promise<void>,
	): Promise<never> => {
		const faults: unknown[] = [error];
		const noteFault = (fault: unknown): void => {
			faults.push(fault);
		};
		// One after the other, so a full disk has room for the row again, and the
		// row is written whether or not the archive could be removed.
		await remove().catch(noteFault);
		await accountExportRequestService
			.update(accountExportRequestId, {
				state: "Failed",
				errorMessage: error instanceof Error ? error.message : String(error),
			})
			.catch(noteFault);
		if (faults.length > 1) {
			throw new AggregateError(
				faults,
				"The export failed, and so did cleaning up after it",
			);
		}
		throw error;
	};

	const files = storedMail(accountConfigId, deps, log);
	const objectKey = await storeArchive(
		Readable.from(zipOf(files, contents), { objectMode: false }),
		(archive) =>
			storageService.storeExportArchiveStream(
				accountConfigId,
				archiveId,
				archive,
			),
	)
		.then((key) => removeAll(contentsIds).then(() => key))
		.catch((error) => fail(error, removeArchive));

	// Delete-me sets deletedAt before it queues the erase, so a config that
	// is gone or deleting now means this archive would outlive the account.
	const live = await accountConfigLive(services, accountConfigId).catch(
		(error) => fail(error, removeArchive),
	);
	if (!live) {
		await removeArchive();
		log.info(
			{ accountConfigId, accountExportRequestId },
			"Account config deleted during export; archive removed",
		);
		return;
	}

	// `Ready` can be stored while its answer gets lost. From here on the request
	// may point at the archive, so only a read of it allows the removal.
	const removeUnlessStored = async (): Promise<void> => {
		const request = await accountExportRequestService.get(
			accountExportRequestId,
		);
		if (request.objectKey !== objectKey) await removeArchive();
	};
	const finished = await accountExportRequestService
		.update(accountExportRequestId, {
			state: "Ready",
			objectKey,
			expiresAt: Date.now() + THIRTY_DAYS_MILLIS,
		})
		.catch((error) => fail(error, removeUnlessStored));
	if (finished.objectKey !== objectKey) {
		await removeArchive();
		log.info(
			{ accountConfigId, accountExportRequestId },
			"Another run finished this export first; archive removed",
		);
		return;
	}

	log.info({ accountConfigId, accountExportRequestId }, "Export ready");
};
