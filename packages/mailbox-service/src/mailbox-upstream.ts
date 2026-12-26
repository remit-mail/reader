const stringField = (value: unknown, key: string): string => {
	if (!(value instanceof Object)) return "";
	const field = Reflect.get(value, key);
	return typeof field === "string" ? field : "";
};

/**
 * Whether a failed DELETE, RENAME or STATUS leaves open that the folder is gone.
 *
 * It never confirms it: only the server's own listing does, and the caller reads
 * that next. A response code other than `NONEXISTENT` is a refusal and settles
 * the question. The text settles nothing, because a refusal can quote a folder
 * whose name reads like "gone".
 */
export const mayBeAbsentUpstream = (error: unknown): boolean =>
	["", "NONEXISTENT"].includes(stringField(error, "serverResponseCode"));

/**
 * The folder is already on the server: a create has nothing left to do.
 *
 * Reading that as a failure marks the row `failed` and rethrows, and since folder
 * management shares the account's per-account FIFO group with mailbox sync, that
 * un-acked rethrow holds back every later sync for the account.
 *
 * Both places the server can say so are read. `message` carries it when the
 * client raises the error itself; RFC 5530's response code and its text carry it
 * when the server does. ImapFlow surfaces a tagged NO as a bare "Command failed"
 * with the code on the error, which is why matching the message alone never
 * caught a real Dovecot answer.
 */
export const isMailboxPresentUpstream = (error: unknown): boolean => {
	if (!(error instanceof Error)) return false;
	if (stringField(error, "serverResponseCode") === "ALREADYEXISTS") return true;
	return /already exists/i.test(
		`${error.message} ${stringField(error, "responseText")}`,
	);
};

/** The reason of a folder change whose last attempt ended without an answer. */
export const CUT_OFF =
	"The change was cut off before it was finished. Try again";

const PERMANENT_REFUSALS = new Set(["NOPERM", "CANNOT", "ALREADYEXISTS"]);

export const isMailboxRefusedUpstream = (error: unknown): boolean =>
	error instanceof Error &&
	PERMANENT_REFUSALS.has(stringField(error, "serverResponseCode"));

/**
 * The server said for good that this folder cannot be opened: it is gone, or the
 * account may not read it. A NO without such a code can be temporary.
 */
export const isFolderClosedUpstream = (error: unknown): boolean =>
	stringField(error, "serverResponseCode") === "NONEXISTENT" ||
	isMailboxRefusedUpstream(error);

/**
 * The mail server doesn't list this folder. ImapFlow asks for that with a LIST
 * after a STATUS or an open was refused, and marks its error with the answer.
 */
export const isFolderUnlistedUpstream = (error: unknown): boolean =>
	error instanceof Object &&
	(Reflect.get(error, "code") === "NotFound" ||
		Reflect.get(error, "mailboxMissing") === true);

export const upstreamFailureReason = (error: unknown): string => {
	const serverText = stringField(error, "responseText").trim();
	if (serverText.length > 0) return serverText;
	return error instanceof Error ? error.message : String(error);
};

/**
 * Something after the server RENAME failed — the local settle, not the
 * mutation. The rename landed, so this is never a refused rename: marking the
 * rows `failed` would offer a retry of work the server has already done, and
 * `fullPath` would go on naming a path the server no longer holds.
 *
 * It is rethrown rather than swallowed. The rows are still `pending` with their
 * targets recorded, so the redelivery's guard passes and the settle runs again;
 * swallowing it would ack the message and leave the subtree `pending` forever,
 * skipped by message sync with no route out.
 */
/**
 * The folder a rename was to move is confirmed gone: the server refused the
 * RENAME as non-existent, and its own listing holds neither the path being left
 * nor the path being aimed at.
 *
 * It is a distinct kind because it is the only answer that may remove a folder
 * and its mail. Re-reading the server's response code at the call site would
 * make every unclassifiable `NONEXISTENT` — a listing that could not be read, a
 * path the comparison normalized wrongly — destroy the user's mail; here the
 * decision is made once, where the evidence is.
 */
export class FolderGoneUpstreamError extends Error {
	name = "FolderGoneUpstreamError";
	readonly cause: unknown;

	constructor(mailboxId: string, oldPath: string, cause: unknown) {
		super(
			`Folder ${mailboxId} is gone from the mail server: neither "${oldPath}" nor its rename target is listed`,
		);
		this.cause = cause;
	}
}

/** The worker found a reason to keep a folder that was to be deleted (D13). */
export class FolderKeptError extends Error {
	name = "FolderKeptError";
}

/**
 * The folder is on the server and only the local write failed. It is rethrown
 * rather than marked `failed`: the row is still `pending`, so the redelivery
 * finds the folder there and settles it.
 */
export class FolderCreateSettleError extends Error {
	name = "FolderCreateSettleError";
	readonly cause: unknown;

	constructor(mailboxId: string, cause: unknown) {
		super(
			`Folder ${mailboxId} was created but the local settle did not finish`,
		);
		this.cause = cause;
	}
}

export class FolderRenameSettleError extends Error {
	name = "FolderRenameSettleError";
	readonly cause: unknown;

	constructor(mailboxId: string, confirmedPath: string, cause: unknown) {
		super(
			`Folder ${mailboxId} was renamed to "${confirmedPath}" but the local settle did not finish`,
		);
		this.cause = cause;
	}
}

/**
 * The folder is gone from the server and only the local removal failed. It is
 * rethrown rather than marked `failed`: the row is still `deleting`, so the
 * redelivery's guard passes and the removal resumes where it stopped.
 */
export class FolderDeleteSettleError extends Error {
	name = "FolderDeleteSettleError";
	readonly cause: unknown;

	constructor(mailboxId: string, cause: unknown) {
		super(
			`Folder ${mailboxId} is gone from the mail server but the local removal did not finish`,
		);
		this.cause = cause;
	}
}
