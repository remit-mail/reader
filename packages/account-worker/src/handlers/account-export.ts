import { Readable } from "node:stream";
import type {
	AccountMail,
	MailboxItem,
	QueueProducer,
	SyncWarningItem,
} from "@remit/data-ports";
import { base36uuid } from "@remit/data-ports/id";
import {
	AccountService,
	ConnectionState,
	SyncPhase,
	SyncWarningStage,
} from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import {
	readSyncChoice,
	type SyncMessageBodyEvent,
	TEXT_IS_LATE_AFTER_MS,
} from "@remit/mailbox-service";
import { shownConnection } from "@remit/mailbox-service/account-credentials";
import {
	isStorageNotFoundError,
	type StorageService,
} from "@remit/storage-service";
import {
	ABOUT_COPY,
	aboutCopy,
	missingMailLine,
	unreadFolderLine,
	unsavedMailLine,
} from "../about-copy.js";
import type { CascadeServices } from "../cascade.js";
import type { AccountExportEvent } from "../events.js";
import { mailPagesOf } from "../mail-pages.js";
import { LongList, type PieceStore, type ZipFile, zipOf } from "../zip.js";

const THIRTY_DAYS_MILLIS = 30 * 24 * 60 * 60 * 1000;

export interface ProcessAccountExportDeps {
	services: CascadeServices;
	storageService: StorageService;
	bodyQueue: Pick<QueueProducer<SyncMessageBodyEvent>, "send">;
	/** As many texts as a sync asks for in one job. */
	bodyBatchSize: number;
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
 * What a sync could not save of this folder. The same kind of warning is kept for
 * a mail that is here and whose flags could not be stored.
 */
const unsavedMailsIn = async (
	{ mailboxId, uidValidity }: MailboxItem,
	{ messageService, syncWarningService }: CascadeServices,
): Promise<SyncWarningItem[]> => {
	const warnings = (await syncWarningService.listByMailboxId(mailboxId)).filter(
		(warning) =>
			warning.stage === "Header" && warning.uidValidity === uidValidity,
	);
	if (warnings.length === 0) return [];
	const saved = await messageService.listByUids(
		mailboxId,
		warnings.map(({ uid }) => uid),
	);
	const savedUids = new Set(saved.map(({ uid }) => uid));
	return warnings.filter(({ uid }) => !savedUids.has(uid));
};

/** Later rounds of a sync move `lastMessageSyncAt` on until they have read it all. */
const isReadToTheEnd = ({
	initialSyncCompletedAt,
	lastMessageSyncAt,
}: MailboxItem): boolean =>
	initialSyncCompletedAt !== undefined &&
	initialSyncCompletedAt >= lastMessageSyncAt;

/**
 * When Remit last read the folder that it read longest ago. A folder that it never
 * read is on the list of what is missing.
 */
const lastReadAt = (folders: readonly MailboxItem[]): number | undefined => {
	const reads = folders
		.map(({ lastMessageSyncAt }) => lastMessageSyncAt)
		.filter((at) => at > 0);
	return reads.length === 0 ? undefined : Math.min(...reads);
};

/**
 * Ask for the texts that are missing, so that a next copy has them. A text that an
 * earlier copy asked for is left out while its job is on its way. The warning says
 * so: it counts the failed rounds, and goes when the text is stored.
 */
const askForTexts = async (
	accountConfigId: string,
	mails: readonly AccountMail[],
	{
		services: { syncWarningService },
		bodyQueue,
		bodyBatchSize,
	}: Pick<ProcessAccountExportDeps, "services" | "bodyQueue" | "bodyBatchSize">,
): Promise<void> => {
	const jobs = new Map<
		string,
		Pick<AccountMail, "accountId" | "mailboxId" | "uidValidity"> & {
			force: boolean;
			mails: AccountMail[];
		}
	>();
	for (const mail of mails) {
		const { accountId, mailboxId, uidValidity } = mail;
		const force = mail.bodyStorageKey !== undefined;
		const key = JSON.stringify([mailboxId, force]);
		const job = jobs.get(key) ?? {
			accountId,
			mailboxId,
			uidValidity,
			force,
			mails: [],
		};
		job.mails.push(mail);
		jobs.set(key, job);
	}
	for (const job of jobs.values()) {
		const { accountId, mailboxId, uidValidity, force, mails } = job;
		for (let from = 0; from < mails.length; from += bodyBatchSize) {
			const batch = mails.slice(from, from + bodyBatchSize);
			const claimed = new Set(
				(
					await syncWarningService.claimRetry(
						batch.map(({ uid }) => ({
							accountConfigId,
							accountId,
							mailboxId,
							uidValidity,
							uid,
							stage: SyncWarningStage.Body,
						})),
						Date.now() - TEXT_IS_LATE_AFTER_MS,
					)
				).map(({ uid }) => uid),
			);
			if (claimed.size === 0) continue;
			await bodyQueue.send({
				body: {
					type: "SYNC_MESSAGE_BODY",
					eventId: base36uuid(),
					timestamp: Date.now(),
					accountId,
					mailboxId,
					messageIds: batch
						.filter(({ uid }) => claimed.has(uid))
						.map(({ messageId }) => messageId),
					force,
				},
			});
		}
	}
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
	deps: ProcessAccountExportDeps,
): AsyncGenerator<ZipFile> {
	const { services, storageService } = deps;
	const accounts =
		await services.accountService.listAllByAccountConfig(accountConfigId);
	const emailOf = new Map(
		accounts.map(({ accountId, email }) => [accountId, email]),
	);
	// An account can stop syncing mail and keep what it has. Remit leaves its
	// mailbox alone then, also for a text that is missing. It does so too while it
	// can't read the account. A password that the mail server refuses only shows
	// in `syncPhase`, and a copy after the next good sync asks again.
	const syncsMail = new Set(
		accounts
			.filter(
				(account) =>
					account.syncedServices.includes(AccountService.Mail) &&
					shownConnection(account).connectionState !==
						ConnectionState.ReauthRequired &&
					account.syncPhase !== SyncPhase.error,
			)
			.map(({ accountId }) => accountId),
	);
	const tooOldBefore = new Map<string, number | undefined>();
	for (const account of accounts) {
		const { limit } = await readSyncChoice(
			services.accountSettingService,
			account,
		);
		tooOldBefore.set(account.accountId, limit?.tooOldBefore);
	}
	// Read before the mail, so mail that a sync saves behind the walk still counts
	// as missing.
	const foldersOf = new Map<string, MailboxItem[]>();
	for (const { accountId } of accounts) {
		foldersOf.set(
			accountId,
			await services.mailboxService.listAllByAccount(accountId),
		);
	}
	const highestUidIn = new Map(
		[...foldersOf.values()]
			.flat()
			.map(({ mailboxId, highWaterMarkUid }) => [mailboxId, highWaterMarkUid]),
	);
	const mailsIn = new Map<string, number>();

	for await (const page of mailPagesOf(services, [...emailOf.keys()])) {
		const withoutText: AccountMail[] = [];
		for (const mail of page) {
			// What is left of a copy that never reached the mail server.
			if (mail.status === "deleted") continue;
			const { accountId, mailboxId, mailboxPath, messageId, uid } = mail;
			// The server's own count of a folder has no mail that we just put there,
			// or that is still on its way.
			if (
				mail.status === "active" &&
				uid <= (highestUidIn.get(mailboxId) ?? 0)
			) {
				mailsIn.set(mailboxId, (mailsIn.get(mailboxId) ?? 0) + 1);
			}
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
		// A mail that is still on its way has no place on the server to read it from, and
		// one that is too old for its account only gets its text when somebody opens it.
		await askForTexts(
			accountConfigId,
			withoutText.filter(
				({ accountId, status, uid, internalDate }) =>
					syncsMail.has(accountId) &&
					status === "active" &&
					uid > 0 &&
					internalDate >= (tooOldBefore.get(accountId) ?? 0),
			),
			deps,
		);
	}

	for (const { accountId, email } of accounts) {
		for (const folder of foldersOf.get(accountId) ?? []) {
			const unsaved = await unsavedMailsIn(folder, services);
			for (const warning of unsaved) {
				await missing.add(unsavedMailLine(email, folder.fullPath, warning));
			}
			tally.missing += unsaved.length;
			if (isReadToTheEnd(folder)) continue;
			const unread =
				folder.messageCount -
				(mailsIn.get(folder.mailboxId) ?? 0) -
				unsaved.length;
			if (unread <= 0) continue;
			await missing.add(unreadFolderLine(email, folder.fullPath, unread));
			tally.missing += unread;
		}
	}

	yield {
		name: ABOUT_COPY,
		body: Readable.from(
			(async function* () {
				yield Buffer.from(
					aboutCopy(
						askedAt,
						tally.mails,
						tally.missing,
						accounts.map(({ accountId, email }) => ({
							email,
							readAt: lastReadAt(foldersOf.get(accountId) ?? []),
						})),
					),
				);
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
