import type { IMailboxRepository, MailboxItem } from "@remit/data-ports";
import { rebaseMailboxPath } from "@remit/data-ports/mailbox-name";
import { MailboxSyncStatus } from "@remit/domain-enums";
import { recordedByRename } from "./mailbox-intent.js";
import type { MailboxRenameEvent } from "./mailbox-queue.js";

/** The rename an event stands for. `timestamp` is the time on the rows it was recorded on. */
export type FolderRename = Pick<
	MailboxRenameEvent,
	"timestamp" | "oldPath" | "newPath"
>;

/** A folder that moved on the server, and the path the server holds it at now. */
export interface RenamedFolder {
	mailboxId: string;
	oldPath: string;
	newPath: string;
	delimiter: string;
}

const TAKEN = "There is already a folder with that name";

/**
 * The path at which the server's own listing holds a folder this code named.
 *
 * The requested string and the path the server keeps are not the same thing.
 * Under a namespace prefix a Dovecot INBOX namespace stores `Projects` as
 * `INBOX.Projects`, which is why the settle adopts the path ImapFlow resolved
 * rather than the one that was asked for (D2) — and a probe comparing the raw
 * request against the listing would read a folder that is plainly there as
 * absent. Without an answer to the RENAME there is no resolved path to adopt, so
 * the account's own prefix stands in for the normalization.
 */
export const listedPath = (
	onServer: ReadonlySet<string>,
	{ namespacePrefix }: Pick<MailboxItem, "namespacePrefix">,
	path: string,
): string | undefined => {
	if (onServer.has(path)) return path;
	const prefixed = `${namespacePrefix}${path}`;
	return !path.startsWith(namespacePrefix) && onServer.has(prefixed)
		? prefixed
		: undefined;
};

/**
 * The rows one rename intent recorded.
 *
 * The settle deliberately does not re-resolve the subtree (D15): membership
 * changes between the intent and the settle — the sweep inserts a row,
 * another client deletes a descendant — and an all-or-nothing settle then
 * either throws, poisoning the account's FIFO group (#339), or resolves
 * leaving every row `pending` forever with no route out, because `failed` is
 * only reachable from a settle that ran.
 *
 * So the rows identify themselves, by the pair `recordedByRename` tests: a
 * target at or under the rename's target is not on its own enough, because a
 * second folder renamed under the same branch would be claimed by a rename
 * that never touched it. A row that appeared afterwards carries no such pair
 * and is not touched.
 *
 * `delimiter` is the renamed folder's own, read from the row the caller
 * already holds — deriving one from whatever the listing happens to contain
 * strands every descendant when that row has gone.
 *
 * The renamed folder comes last, whatever the caller writes: the redelivery's
 * guard reads that row and nothing else, so while it still carries the intent a
 * run that stopped half-way is finished by the next one.
 */
export const rowsOfRename = async (
	mailboxService: Pick<IMailboxRepository, "findBySyncStatus">,
	accountId: string,
	{ oldPath, newPath }: Pick<FolderRename, "oldPath" | "newPath">,
	delimiter: string,
	from: readonly MailboxItem["syncStatus"][],
): Promise<MailboxItem[]> => {
	const rows: MailboxItem[] = [];
	for (const syncStatus of from) {
		rows.push(
			...(await mailboxService.findBySyncStatus(accountId, syncStatus)),
		);
	}
	const carrying = rows.filter((row) =>
		recordedByRename(row, oldPath, newPath, delimiter),
	);
	return [
		...carrying.filter((row) => row.fullPath !== oldPath),
		...carrying.filter((row) => row.fullPath === oldPath),
	];
};

/**
 * T5, per row (D15): each of these rows adopts its own confirmed path, drops the
 * recorded target and settles `synced`, on its own conditional write. A row
 * another client moved in between fails its predicate and is skipped rather than
 * overwritten; a row that is gone is skipped for free.
 *
 * `confirmed` is the path the renamed folder has on the server now. It
 * re-prefixes each recorded target, so a normalization the requested string did
 * not carry moves the whole branch rather than the folder alone.
 *
 * A path that another row already has can't be taken: that folder was there
 * first, or a sync found this one under a row of its own. Such a row settles as
 * `failed`, and the sweep takes it from there.
 *
 * **The rows are written in the order they come, the named folder last, and that
 * ordering is load-bearing.** The redelivery's guard reads that row and nothing
 * else, so it is the witness for the whole settle: while it still carries the
 * intent, a redelivery re-enters and finishes whatever the last attempt left.
 * Settling it first would ack a run that died part-way through its descendants.
 *
 * @returns The rows that settled on their new path
 */
export const settleRename = async (
	mailboxService: Pick<IMailboxRepository, "findByPath" | "transition">,
	log: { info(obj: Record<string, unknown>, msg: string): void },
	rows: readonly MailboxItem[],
	target: string,
	confirmed: string,
	delimiter: string,
	recordedBy?: number,
): Promise<MailboxItem[]> => {
	const settled: MailboxItem[] = [];
	for (const row of rows) {
		const { accountId, mailboxId, pendingPath, syncStatus } = row;
		if (pendingPath === undefined) continue;
		const fullPath = rebaseMailboxPath(
			pendingPath,
			target,
			confirmed,
			delimiter,
		);
		if (fullPath === undefined) continue;
		const holder = await mailboxService.findByPath(accountId, fullPath);
		const isTaken = holder !== null && holder.mailboxId !== mailboxId;
		const to = isTaken ? MailboxSyncStatus.failed : MailboxSyncStatus.synced;
		const written = await mailboxService.transition(accountId, mailboxId, {
			from: [syncStatus],
			wherePendingPath: pendingPath,
			recordedBy,
			to,
			set: isTaken ? { syncFailureReason: TAKEN } : { fullPath },
		});
		if (written && !isTaken) settled.push(written);
		log.info(
			{
				accountId,
				mailboxId,
				intent: "rename",
				from: syncStatus,
				to,
				fullPath,
				outcome: written ? "settled" : "superseded",
			},
			"Settled renamed folder",
		);
	}
	return settled;
};
