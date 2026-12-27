const stringField = (value: unknown, key: string): string => {
	if (!(value instanceof Object)) return "";
	const field = Reflect.get(value, key);
	return typeof field === "string" ? field : "";
};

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

export const MAIL_ON_ITS_WAY =
	"Mail is still on its way into or out of this folder, so it was not deleted. Try again in a moment.";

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

/** Trying the folder change again can't help. The person reads the message. */
export class FolderChangeRefusedError extends Error {
	name = "FolderChangeRefusedError";
}
