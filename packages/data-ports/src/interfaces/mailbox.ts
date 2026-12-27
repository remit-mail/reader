import type {
	CreateMailboxInput,
	CreateMailboxResult,
	MailboxItem,
	MailboxSubtreeTransitionIntent,
	MailboxSummary,
	MailboxTransitionIntent,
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
	/**
	 * Move one folder's mutation state from the state the caller read to the
	 * state it decided on, as one conditional write
	 * (docs/architecture/folder-rename-and-delete.md D3). The only writer of
	 * `syncStatus` and `pendingPath` — so a folder state written without a
	 * predicate is a type error rather than a convention.
	 *
	 * The predicate names one of the six states, not one of the four enum
	 * values: `wherePendingPath` as a string requires equality, `null` requires
	 * the column to be NULL, and omitting it predicates on `syncStatus` alone.
	 * A create settle that leaves it out matches a row a rename has claimed and
	 * strands it `synced` with a target on it, which is the seventh combination
	 * the invariant forbids.
	 *
	 * Resolves with the written row when the predicate matched, and with `null`
	 * when it did not — the row is absent, or somebody else won. The loser
	 * re-reads and re-decides; it never blind-retries and never writes anyway.
	 */
	transition(
		accountId: string,
		mailboxId: string,
		intent: MailboxTransitionIntent,
	): Promise<MailboxItem | null>;
	/**
	 * Record one intent across a folder and every descendant, all-or-nothing, in
	 * one UPDATE (D6), guarded on no row of the subtree being outside a
	 * from-state, so a concurrent single-row transition makes it write nothing
	 * rather than being missed by a prior read.
	 *
	 * Resolves with every written row, or with `null` when any row in the
	 * subtree was not in an accepted from-state — in which case nothing was
	 * written. The named folder comes first and its descendants follow, but a
	 * caller wanting one row should find it by `mailboxId` rather than lean on
	 * that. This serves the intent only: a settle is per-row (D15).
	 */
	transitionSubtree(
		accountId: string,
		mailboxId: string,
		intent: MailboxSubtreeTransitionIntent,
	): Promise<MailboxItem[] | null>;
	delete(accountId: string, mailboxId: string): Promise<void>;
	/**
	 * Take away a folder that the mail server no longer has. Its row goes last: while
	 * mail stands in it, or a move of ours is taking mail out of it, the row stays as
	 * `gone`. It then gives its path free, and only {@link findBySyncStatus} still
	 * reads it. Every other read answers as if the folder has no row. The row of a copy
	 * that was given up (`deleted`) stands for no mail, so it goes with the folder.
	 *
	 * Nothing happens when the folder isn't at the path that the caller read any more,
	 * or when a change of ours is recorded on it.
	 */
	deleteOnceEmpty(
		folder: Pick<MailboxItem, "accountId" | "mailboxId" | "fullPath">,
	): Promise<void>;
	deleteMany(accountId: string, mailboxIds: string[]): Promise<void>;
	/**
	 * Remove a folder along with the mail it holds (D8): the messages through
	 * `deleteMessageSubtree`, so the eleven per-message child tables go; then the
	 * mailbox's own child rows; then, last, the mailbox row itself.
	 *
	 * "Its own child rows" includes a `message_placement_move` marker naming this
	 * folder as a move's *destination*, not only as its source. The folder it
	 * points at is gone, so the move it records can never land, and leaving the
	 * marker behind holds a message elsewhere in the account unsettled forever.
	 * A `message_flag_push` marker goes only with its mail: one that names this
	 * folder can belong to a mail that has moved out, and still owes its push.
	 *
	 * Ordered, batched and resumable rather than one transaction — the caller
	 * keeps the row `deleting` until this returns, so a redelivery re-enters and
	 * continues. `filter` rows bound to this mailbox are never touched: D16
	 * refuses the delete while any binding stands, so there is nothing to unbind
	 * and deleting a user's filters is not a folder delete's decision.
	 *
	 * `erasedUids` are the mails that are gone for good with the folder: `Gone`. Every other mail of the folder `MayReturn` from another one.
	 */
	deleteMailboxWithMail(
		accountId: string,
		mailboxId: string,
		erasedUids: readonly number[],
	): Promise<void>;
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
