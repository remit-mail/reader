import { Readable } from "node:stream";
import type { AccountMail } from "@remit/data-ports";
import { base36uuid } from "@remit/data-ports/id";
import type { Logger } from "@remit/logger";
import {
	isStorageNotFoundError,
	type StorageService,
} from "@remit/storage-service";
import {
	ABOUT_COPY,
	aboutCopy,
	missingMailLine,
	unreadFolderLine,
} from "../about-copy.js";
import type { CascadeServices } from "../cascade.js";
import type { AccountExportEvent } from "../events.js";
import { mailPagesOf } from "../mail-pages.js";
import { LongList, type PieceStore, type ZipFile, zipOf } from "../zip.js";

const THIRTY_DAYS_MILLIS = 30 * 24 * 60 * 60 * 1000;

export interface ProcessAccountExportDeps {
	services: CascadeServices;
	storageService: StorageService;
}

interface CopyTally {
	mails: number;
	missing: number;
}

/**
 * The text of a mail, or null when none is stored. A mail made by our own copy
 * has no text under its own id: its row points at the text of the original.
 */
const openText = async (
	storageService: StorageService,
	accountConfigId: string,
	{ accountId, messageId, bodyStorageKey }: AccountMail,
): Promise<Readable | null> => {
	const own = await storageService.retrieveMessageBodyStream(
		accountConfigId,
		accountId,
		messageId,
	);
	if (own || !bodyStorageKey) return own;
	return storageService
		.retrieveStream(bodyStorageKey)
		.catch((error: unknown) => {
			if (isStorageNotFoundError(error)) return null;
			throw error;
		});
};

/**
 * Every mail, and at the end the file that says what the copy holds. `tally`
 * is complete once that file is given.
 */
async function* filesOfCopy(
	accountConfigId: string,
	askedAt: number,
	tally: CopyTally,
	missing: LongList,
	{ services, storageService }: ProcessAccountExportDeps,
): AsyncGenerator<ZipFile> {
	const accounts =
		await services.accountService.listAllByAccountConfig(accountConfigId);
	const emailOf = new Map(
		accounts.map(({ accountId, email }) => [accountId, email]),
	);
	const mailsIn = new Map<string, number>();

	for await (const page of mailPagesOf(services, [...emailOf.keys()])) {
		const withoutText: AccountMail[] = [];
		for (const mail of page) {
			// What is left of a copy that never reached the mail server.
			if (mail.status === "deleted") continue;
			const { accountId, mailboxId, mailboxPath, messageId } = mail;
			mailsIn.set(mailboxId, (mailsIn.get(mailboxId) ?? 0) + 1);
			const body = await openText(storageService, accountConfigId, mail);
			if (!body) {
				withoutText.push(mail);
				continue;
			}
			yield {
				name: `accounts/${accountId}/${mailboxPath}/${messageId}.eml`.replace(
					/[\\/]+/g,
					"/",
				),
				body,
			};
			tally.mails += 1;
		}
		const listed = new Map(
			(
				await services.threadMessageService.get(
					accountConfigId,
					withoutText.flatMap(({ threadMessageId }) => threadMessageId ?? []),
				)
			).map((row) => [row.messageId, row]),
		);
		for (const mail of withoutText) {
			await missing.add(
				missingMailLine(
					emailOf.get(mail.accountId) ?? "",
					mail,
					listed.get(mail.messageId),
				),
			);
			tally.missing += 1;
		}
	}

	for (const { accountId, email } of accounts) {
		const folders = await services.mailboxService.listAllByAccount(accountId);
		for (const folder of folders) {
			if (folder.initialSyncCompletedAt !== undefined) continue;
			const unread = folder.messageCount - (mailsIn.get(folder.mailboxId) ?? 0);
			if (unread <= 0) continue;
			await missing.add(unreadFolderLine(email, folder.fullPath, unread));
			tally.missing += unread;
		}
	}

	yield {
		name: ABOUT_COPY,
		body: Readable.from(
			(async function* () {
				yield Buffer.from(aboutCopy(askedAt, tally.mails, tally.missing));
				yield* missing.read();
			})(),
		),
	};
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

	// Long lists are stored next to the archive until its end is made: its table
	// of contents, and the mails that are missing.
	const listsId = `${archiveId}-lists`;
	const piecesOf = (list: string): PieceStore => ({
		write: async (piece, bytes) => {
			await storageService.storeExportArchiveStream(
				accountConfigId,
				`${listsId}/${list}-${piece}`,
				Readable.from([bytes]),
			);
		},
		read: (piece) =>
			storageService.retrieveExportArchiveStream(
				accountConfigId,
				`${listsId}/${list}-${piece}`,
			),
	});
	const removeLists = (): Promise<void> =>
		storageService.deletePrefix(`exports/${accountConfigId}/${listsId}/`);
	const removeArchive = async (): Promise<void> => {
		await storageService.deleteExportArchive(accountConfigId, archiveId);
		await removeLists();
	};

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

	const tally: CopyTally = { mails: 0, missing: 0 };
	const files = filesOfCopy(
		accountConfigId,
		started.createdAt,
		tally,
		new LongList(piecesOf("missing")),
		deps,
	);
	const objectKey = await storeArchive(
		Readable.from(zipOf(files, piecesOf("contents")), { objectMode: false }),
		(archive) =>
			storageService.storeExportArchiveStream(
				accountConfigId,
				archiveId,
				archive,
			),
	).catch((error) => fail(error, removeArchive));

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
		if (request.objectKey === objectKey) await removeLists();
		else await removeArchive();
	};
	const finished = await accountExportRequestService
		.update(accountExportRequestId, {
			state: "Ready",
			objectKey,
			missingMailCount: tally.missing,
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

	log.info(
		{ accountConfigId, accountExportRequestId, ...tally },
		"Export ready",
	);
	await removeLists();
};
