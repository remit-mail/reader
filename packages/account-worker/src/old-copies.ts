import { isNotFoundError } from "@remit/data-ports/errors";
import {
	buildExportArchivesPrefix,
	type StorageService,
} from "@remit/storage-service";
import type { CascadeServices } from "./cascade.js";

/**
 * Remove this person's copies that are past `expiresAt`, with what other runs of
 * the same request left behind.
 *
 * Only the requests decide. One without an `expiresAt` in the past keeps all its
 * files, because nothing shows whether a run of it is alive, waits for another
 * try or broke off. Files without a request stay too.
 */
export const removeOldCopies = async (
	accountConfigId: string,
	{ accountExportRequestService }: CascadeServices,
	storageService: StorageService,
): Promise<void> => {
	const now = Date.now();
	for (const archiveId of await storageService.listExportArchives(
		accountConfigId,
	)) {
		const [requestId = archiveId] = archiveId.split("-");
		const request = await accountExportRequestService
			.get(requestId)
			.catch((error: unknown) => {
				if (isNotFoundError(error)) return null;
				throw error;
			});
		if (request?.state !== "Ready") continue;
		if (request.expiresAt === undefined || request.expiresAt > now) continue;
		await storageService.deletePrefix(
			`${buildExportArchivesPrefix(accountConfigId)}${archiveId}/`,
		);
	}
};
