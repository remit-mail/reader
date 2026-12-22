import type { QueueStore } from "./store.js";

/** The queue the backend sends move, copy, delete and Empty Trash jobs to. */
const FOLDER_JOB_QUEUE = "remit-mailboxes.fifo";

interface StoredJob {
	type: string;
	schemaVersion?: number;
	operation?: string;
}

const isUpgradable = ({ type, schemaVersion, operation }: StoredJob) => {
	switch (type) {
		case "MESSAGE_MOVE":
		case "MESSAGE_COPY":
			return schemaVersion === undefined;
		case "EMPTY_TRASH":
			return schemaVersion === 2;
		case "MESSAGE_DELETE":
			return schemaVersion === 2 && operation === "move_to_trash";
		default:
			return false;
	}
};

/**
 * Releases up to v0.12.1 queued a move or copy without a version, and a delete
 * or Empty Trash as version 2. The worker reads version 3 only, which is the
 * same job without the folder paths, so a job that waited through the update
 * gets that version.
 *
 * A permanent delete of version 2 stays as it is. It names no UIDVALIDITY, so
 * nothing proves which mail its uid means, and the worker gives the mail back.
 */
export const upgradeFolderJobs = (store: QueueStore): void =>
	store.rewriteBodies(FOLDER_JOB_QUEUE, (body) => {
		const job: StoredJob = JSON.parse(body);
		return isUpgradable(job)
			? JSON.stringify({ ...job, schemaVersion: 3 })
			: undefined;
	});
