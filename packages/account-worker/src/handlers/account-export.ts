import { once } from "node:events";
import { PassThrough, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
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
	signal: AbortSignal,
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
				signal.throwIfAborted();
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
				// The entry ends even when the read breaks off: the archive waits for
				// that, and never learns that a stream it was given has failed.
				const entry = new PassThrough();
				archive.append(entry, {
					name: `accounts/${account.accountId}/${mailbox.fullPath ?? mailbox.mailboxId}/${message.messageId}.eml`,
				});
				await Promise.all([
					once(archive, "entry"),
					pipeline(body, entry, { signal, end: false }).finally(() =>
						entry.end(),
					),
				]);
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
 * both sides, and is what this throws once the reads, the archive and the store
 * have all ended.
 */
const writeArchive = async (
	append: (archive: ZipArchive, signal: AbortSignal) => Promise<number>,
	store: (archive: Readable) => Promise<string>,
): Promise<WrittenArchive> => {
	const { ZipArchive } = await import("archiver");
	const archive = new ZipArchive({ zlib: { level: 6 } });
	const output = new PassThrough();
	const cancel = new AbortController();
	const fail = (error: Error): void => cancel.abort(error);

	cancel.signal.addEventListener("abort", () => {
		// The archive only ends once it is read to its end, so with the store
		// gone the rest of it runs off here.
		archive.unpipe(output);
		archive.resume();
		output.destroy();
	});
	archive.on("error", fail);
	archive.pipe(output);

	const stored = store(output);
	stored.catch(fail);
	const appended = append(archive, cancel.signal);
	appended.catch(fail);
	const ended = appended.finally(() => archive.finalize());

	await Promise.allSettled([stored, ended]);
	cancel.signal.throwIfAborted();
	return { objectKey: await stored, entryCount: await ended };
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
			(archive, signal) =>
				appendMessageBodies(
					archive,
					accountConfigId,
					services,
					storageService,
					signal,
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
		// One after the other, so a full disk has room for the row again, and the
		// row is written whether or not the half archive could be removed.
		const cleanup = [
			...(await Promise.allSettled([
				storageService.deleteExportArchive(
					accountConfigId,
					accountExportRequestId,
				),
			])),
			...(await Promise.allSettled([
				accountExportRequestService.update(accountExportRequestId, {
					state: "Failed",
					errorMessage: error instanceof Error ? error.message : String(error),
				}),
			])),
		];
		const faults = cleanup.flatMap((step) =>
			step.status === "rejected" ? [step.reason] : [],
		);
		if (faults.length > 0) {
			throw new AggregateError(
				[error, ...faults],
				"The export failed, and so did cleaning up after it",
			);
		}
		throw error;
	}
};
