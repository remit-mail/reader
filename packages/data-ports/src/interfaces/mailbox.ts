import type {
	CreateMailboxInput,
	CreateMailboxResult,
	MailboxItem,
	MailboxSummary,
	MailboxTransition,
	ResultList,
	UpdateMailboxInput,
} from "../types.js";

export interface IMailboxRepository {
	create(input: CreateMailboxInput): Promise<CreateMailboxResult>;
	get(accountId: string, mailboxId: string): Promise<MailboxItem>;
	get(accountId: string, mailboxIds: string[]): Promise<MailboxItem[]>;
	/**
	 * Resolve the owning accountId for a mailbox by its (globally unique) id,
	 * without a tenant scope. Returns only the owner id (no row content); null
	 * when the mailbox does not exist.
	 *
	 * The result is NOT a trusted tenant — it is derived from the row, so it must
	 * never be fed back as the scope of a request-facing read. It has two uses:
	 * pure system routing that has no tenant of its own (stream bridge), and ownership bootstrap where a request-facing caller
	 * compares the resolved owner's accountConfigId against its OWN authenticated
	 * accountConfigId to decide the caller may proceed.
	 */
	resolveAccountId(mailboxId: string): Promise<string | null>;
	update(
		accountId: string,
		mailboxId: string,
		input: UpdateMailboxInput,
		remove?: string[],
	): Promise<MailboxItem>;
	/**
	 * Stamp a folder the mail server holds nothing new in as synced at `at`, as
	 * one conditional write. Message sync runs beside the mailbox sweep, so this
	 * writes nothing once the row has another path, cursor state or
	 * `lastMessageSyncAt` than `seen`. Every message-sync result moves that stamp.
	 */
	stampUnchanged(seen: MailboxItem, at: number): Promise<void>;
	/**
	 * Write how far a sync round read a folder, as one conditional write. It writes
	 * nothing once another round or {@link readAgain} moved the folder on since `seen`,
	 * because the position of this round is old then. A {@link stampUnchanged} in
	 * between moved nothing.
	 *
	 * @returns Whether it was written
	 */
	savePosition(seen: MailboxItem, input: UpdateMailboxInput): Promise<boolean>;
	/**
	 * Have message sync read every folder of the account again. A round that runs
	 * meanwhile can't undo it, because its {@link savePosition} writes nothing then.
	 * `NewestDown` starts each folder again at its newest mail, and `News` leaves it
	 * where it is. Rows that are there stay as they are.
	 */
	readAgain(accountId: string, from: "NewestDown" | "News"): Promise<void>;
	/**
	 * Put every folder of the account back to never read, also those that are `gone`. A
	 * round that runs meanwhile can't undo it, as with {@link readAgain}. While the mail
	 * of the account is off, this marks the folders that give up their mail.
	 */
	forgetPositions(accountId: string): Promise<void>;
	/** The folders that were never read, or were put back to that, and hold mail. */
	listNeverReadWithMail(accountId: string): Promise<string[]>;
	/**
	 * Move `initialSyncCompletedAt` of these folders up to `at`, as one conditional
	 * write, for a sync round that counts them as done from its start. A folder
	 * whose message sync has not finished keeps its own stamp. `updatedAt` stays as
	 * it is, because a folder that waits for its delete is known by it.
	 */
	stampCounted(
		accountId: string,
		mailboxIds: readonly string[],
		at: number,
	): Promise<void>;
	/**
	 * Mark a folder for a cursor rebuild, as one conditional write. It writes
	 * nothing once the row has another UIDVALIDITY than `comparedUidValidity`, or
	 * is not `normal`: a rebuild that finished or began meanwhile stands.
	 */
	markCursorInvalid(
		accountId: string,
		mailboxId: string,
		comparedUidValidity: number,
	): Promise<void>;
	/** @returns The written row, or `null` when the folder is gone or in another state */
	transition(
		accountId: string,
		mailboxId: string,
		step: MailboxTransition,
	): Promise<MailboxItem | null>;
	/**
	 * A create or rename is done: the folder stands at `path` on the server, and all
	 * that is in it moved along.
	 *
	 * @returns `false`, with nothing written, when another folder has that path
	 */
	settleAt(folder: MailboxItem, path: string): Promise<boolean>;
	delete(accountId: string, mailboxId: string): Promise<void>;
	/**
	 * Take away a folder that the mail server no longer has. Its row goes last: while
	 * mail stands in it, or a move of ours is taking mail out of it, the row stays as
	 * `gone`. It then gives its path free, and only {@link findBySyncStatus} still
	 * reads it. Every other read answers as if the folder has no row. A
	 * `deleted` row stands for no mail, so it goes with the folder.
	 *
	 * Nothing happens when the folder isn't at the path that the caller read any more,
	 * or when a change of ours is recorded on it.
	 */
	deleteOnceEmpty(
		folder: Pick<MailboxItem, "accountId" | "mailboxId" | "fullPath">,
	): Promise<void>;
	deleteMany(accountId: string, mailboxIds: string[]): Promise<void>;
	/**
	 * Remove a folder along with the mail it holds: the messages through
	 * `deleteMessageSubtree`, so the eleven per-message child tables go; then the
	 * mailbox's own child rows; then, last, the mailbox row itself.
	 *
	 * A `message_flag_push` marker goes only with its mail: one that names this
	 * folder can belong to a mail that has moved out, and still owes its push.
	 *
	 * Ordered, batched and resumable rather than one transaction — the caller
	 * keeps the row `deleting` until this returns, so a redelivery re-enters and
	 * continues. `filter` rows bound to this mailbox are never touched: the
	 * request refuses the delete while any binding stands, so there is nothing to unbind
	 * and deleting a user's filters is not a folder delete's decision.
	 *
	 * Mail that was erased for good is gone before (`deleteErased`). What still
	 * stands here `MayReturn` from another folder.
	 */
	deleteMailboxWithMail(accountId: string, mailboxId: string): Promise<void>;
	listByAccount(
		accountId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<MailboxItem>>;
	listAllByAccount(accountId: string): Promise<MailboxItem[]>;
	listSummariesByAccounts(
		accountIds: readonly string[],
	): Promise<MailboxSummary[]>;
	/**
	 * Up to `limit` folders of `accountIds`, by account id and then path,
	 * starting after `after`. An `after` whose account is not in `accountIds`
	 * starts at the next account that is.
	 */
	listInPathOrder(
		accountIds: readonly string[],
		options: {
			after?: { accountId: string; fullPath: string };
			limit: number;
		},
	): Promise<MailboxItem[]>;
	findByPath(accountId: string, fullPath: string): Promise<MailboxItem | null>;
	getOrCreateByPath(
		accountId: string,
		fullPath: string,
		defaults: Omit<CreateMailboxInput, "accountId" | "fullPath">,
	): Promise<MailboxItem>;
	findByPathPrefix(
		accountId: string,
		pathPrefix: string,
		delimiter?: string,
	): Promise<MailboxItem[]>;
	/** The only read that gives folders that are `gone`, when asked for those. */
	findBySyncStatus(
		accountId: string,
		syncStatus: MailboxItem["syncStatus"],
	): Promise<MailboxItem[]>;
}
