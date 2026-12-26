import { isNotFoundError } from "@remit/data-ports/errors";
import {
	buildExportArchivesPrefix,
	type StorageService,
} from "@remit/storage-service";
import type { CascadeServices } from "./cascade.js";

const THIRTY_DAYS_MILLIS = 30 * 24 * 60 * 60 * 1000;

/** From when on the server may remove a copy that gets ready now. */
export const expiresAtFrom = (now: number): number => now + THIRTY_DAYS_MILLIS;

/**
 * Remove this person's copies that are past their date, with everything that
 * their runs left behind.
 *
 * Only the requests decide, and files without a request stay. A copy that isn't
 * `Ready` counts from its last change, which is at or after the start of its last
 * run. The files are listed before the requests are read. So a run that starts
 * meanwhile is either not in the list, or its request is new again. It never uses
 * files of an earlier run.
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
		if (!request) continue;
		const until =
			request.state === "Ready"
				? (request.expiresAt ?? Number.POSITIVE_INFINITY)
				: expiresAtFrom(request.updatedAt);
		if (until > now) continue;
		await storageService.deletePrefix(
			`${buildExportArchivesPrefix(accountConfigId)}${archiveId}/`,
		);
	}
};
