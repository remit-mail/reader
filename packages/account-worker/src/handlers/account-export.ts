import { once } from "node:events";
import { PassThrough, type Readable } from "node:stream";
import type { Logger } from "@remit/logger";
import type { StorageService } from "@remit/storage-service";
import type { ZipArchive } from "archiver";
import type { CascadeServices } from "../cascade.js";
import type { AccountExportEvent } from "../events.js";

const THIRTY_DAYS_MILLIS = 30 * 24 * 60 * 60 * 1000;

export interface ProcessAccountExportDeps {
	services: CascadeServices;
	storageService: StorageService;
}

const appendMessageBodies = async (
	archive: ZipArchive,
	accountConfigId: string,
	services: CascadeServices,
	storageService: StorageService,
	cancel: AbortController,
	log: Logger,
): Promise<number> => {
	const { accountConfigService, accountService, messageService } = services;
	let appended = 0;

	const accountConfigDescription =
		await accountConfigService.describe(accountConfigId);

	for (const account of accountConfigDescription.account) {
		const accountDescription = await accountService.describe(account.accountId);

		for (const mailbox of accountDescription.mailbox) {
			const messages = await messageService.listAllByMailbox(mailbox.mailboxId);

			for (const message of messages) {
				cancel.signal.throwIfAborted();
				const body = await storageService.retrieveMessageBodyStream(
					accountConfigId,
					account.accountId,
					message.messageId,
				);

				if (!body) {
					log.info(
						{ accountConfigId, messageId: message.messageId },
						"No raw body for message, skipping",
					);
					continue;
				}

				// One body in flight at a time, so an export holds one message in
				// memory and one open storage read, not the whole account.
				body.on("error", (error) => cancel.abort(error));
				const written = once(archive, "entry", { signal: cancel.signal });
				archive.append(body, {
					name: `accounts/${account.accountId}/${mailbox.fullPath ?? mailbox.mailboxId}/${message.messageId}.eml`,
				});
				await written.finally(() => body.destroy());
				appended += 1;
			}
		}
	}

	return appended;
};

interface WrittenArchive {
	objectKey: string;
	entryCount: number;
}

/**
 * Zip what `append` adds and store it as it is made. Whatever fails first stops
 * both sides, and is what this throws once both have stopped.
 */
const writeArchive = async (
	append: (archive: ZipArchive, cancel: AbortController) => Promise<number>,
	store: (archive: Readable) => Promise<string>,
): Promise<WrittenArchive> => {
	const { ZipArchive } = await import("archiver");
	const archive = new ZipArchive({ zlib: { level: 6 } });
	const output = new PassThrough();
	const cancel = new AbortController();
	const fail = (error: Error): void => cancel.abort(error);

	cancel.signal.addEventListener("abort", () => {
		archive.abort();
		// Without the error, which nothing would catch before the store reads.
		output.destroy();
	});
	archive.on("warning", fail);
	archive.on("error", fail);
	archive.pipe(output);

	const stored = store(output);
	const appended = append(archive, cancel).then((entryCount) => {
		// Not awaited: it never settles once the store has stopped reading, and
		// the store ends only when the archive has.
		archive.finalize().catch(fail);
		return entryCount;
	});
	stored.catch(fail);
	appended.catch(fail);

	await Promise.allSettled([stored, appended]);
	cancel.signal.throwIfAborted();
	return { objectKey: await stored, entryCount: await appended };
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

export const processAccountExport = async (
	event: AccountExportEvent,
	log: Logger,
	{ services, storageService }: ProcessAccountExportDeps,
): Promise<void> => {
	const { accountConfigId, accountExportRequestId } = event;
	const { accountExportRequestService } = services;

	if (!(await accountConfigLive(services, accountConfigId))) {
		log.info(
			{ accountConfigId, accountExportRequestId },
			"Account config is being deleted; export skipped",
		);
		return;
	}
	await accountExportRequestService.get(accountExportRequestId);
	await accountExportRequestService.update(accountExportRequestId, {
		state: "Processing",
	});
	log.info(
		{ accountConfigId, accountExportRequestId },
		"Export processing started",
	);

	try {
		const { objectKey, entryCount } = await writeArchive(
			(archive, cancel) =>
				appendMessageBodies(
					archive,
					accountConfigId,
					services,
					storageService,
					cancel,
					log,
				),
			(archive) =>
				storageService.storeExportArchiveStream(
					accountConfigId,
					accountExportRequestId,
					archive,
				),
		);

		// Delete-me sets deletedAt before it queues the erase, so a config that
		// is gone or deleting now means this archive would outlive the account.
		if (!(await accountConfigLive(services, accountConfigId))) {
			await storageService.deleteExportArchive(
				accountConfigId,
				accountExportRequestId,
			);
			log.info(
				{ accountConfigId, accountExportRequestId },
				"Account config deleted during export; archive removed",
			);
			return;
		}

		const expiresAt = Date.now() + THIRTY_DAYS_MILLIS;

		await accountExportRequestService.update(accountExportRequestId, {
			state: "Ready",
			objectKey,
			expiresAt,
		});

		log.info(
			{ accountConfigId, accountExportRequestId, entryCount },
			"Export ready",
		);
	} catch (error) {
		// The half archive goes first, so a full disk has room for the row. Neither
		// step may stop the next one, or take the place of what went wrong.
		await storageService
			.deleteExportArchive(accountConfigId, accountExportRequestId)
			.catch((removalError) => {
				log.error(
					{ accountConfigId, accountExportRequestId, error: removalError },
					"Failed export left its archive in storage",
				);
			});
		await accountExportRequestService
			.update(accountExportRequestId, {
				state: "Failed",
				errorMessage: error instanceof Error ? error.message : String(error),
			})
			.catch((updateError) => {
				log.error(
					{ accountConfigId, accountExportRequestId, error: updateError },
					"Failed export not marked Failed",
				);
			});
		throw error;
	}
};
