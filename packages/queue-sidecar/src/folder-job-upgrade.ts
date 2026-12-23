import { sql } from "drizzle-orm";
import type { QueueStore } from "./store.js";

/** The queue the backend sends move, copy, delete and Empty Trash jobs to. */
const FOLDER_JOB_QUEUE = "remit-mailboxes.fifo";

/**
 * The queue takes any body, so SQLite selects and rewrites: a body it cannot
 * read is no old job, and nothing here can throw on it and stop the start.
 * SQLite reads JSON up to a NUL, which the worker cannot, so a NUL counts too.
 */
const UPGRADED_BODY = sql<string | null>`CASE
	WHEN json_valid(body) AND instr(body, char(0)) = 0 THEN
	CASE WHEN
		(body ->> '$.type' IN ('MESSAGE_MOVE', 'MESSAGE_COPY')
			AND body ->> '$.schemaVersion' IS NULL)
		OR (body ->> '$.type' = 'EMPTY_TRASH'
			AND body ->> '$.schemaVersion' = 2)
		OR (body ->> '$.type' = 'MESSAGE_DELETE'
			AND body ->> '$.schemaVersion' = 2
			AND body ->> '$.operation' = 'move_to_trash')
	THEN json_set(body, '$.schemaVersion', 3) END
END`;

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
	store.rewriteBodies(FOLDER_JOB_QUEUE, UPGRADED_BODY);
