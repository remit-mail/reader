import type { ClassifierStatsItem } from "../classifier-scores.js";
import type {
	AccountMail,
	CreateMessageInput,
	IdentityCandidate,
	MailPlace,
	MailWithoutFolder,
	MailWithoutText,
	MessageDescription,
	MessageItem,
	MoveReason,
	PlacementPredicate,
	PlacementTransitionInput,
	ResultList,
	RowPlacement,
	RowToRebuild,
	ServerFlagsWrite,
	SightedMailWrite,
	UpdateMessageInput,
} from "../types.js";

/**
 * What the caller knows about a mail whose row it removes.
 *
 * - `Gone`: the server showed the mail of this row, Remit erased it, and no other
 *   folder on the mail server holds it. Its labels and its invitations go too.
 * - `MayReturn`: it left its place, and another folder can still hold it. Sync
 *   then lists it again under the same id, so its labels and the answers to its
 *   invitations stay. An invitation nobody answered goes: reading the mail again
 *   brings it back.
 */
export type RemovedMail = "Gone" | "MayReturn";

export interface IMessageRepository {
	create(input: CreateMessageInput): Promise<MessageItem>;
	upsert(input: CreateMessageInput): Promise<MessageItem>;
	upsertWithStatus(
		input: CreateMessageInput,
	): Promise<{ item: MessageItem; created: boolean }>;
	get(messageId: string): Promise<MessageItem>;
	get(messageIds: string[]): Promise<MessageItem[]>;
	update(messageId: string, input: UpdateMessageInput): Promise<MessageItem>;
	clearBodyStorageKey(messageId: string): Promise<MessageItem>;
	clearSpamReport(messageId: string): Promise<MessageItem>;
	setSearchText(messageId: string, text: string): Promise<void>;
	copyMessage(
		sourceMessageId: string,
		input: CreateMessageInput,
	): Promise<{ item: MessageItem; created: boolean }>;
	syncSearch(messageIds: string[]): Promise<void>;
	listMissingSearchText(
		after: string,
		limit: number,
	): Promise<Array<{ messageId: string; bodyStorageKey: string }>>;
	delete(messageId: string, mail: RemovedMail): Promise<void>;
	deleteMany(messageIds: string[], mail: RemovedMail): Promise<void>;
	/**
	 * Delete the row, its per-message subtree and its thread listings, only
	 * while its placement still matches what the caller read (imap-mutations
	 * R3). Resolves `false` when the predicate did not match and nothing was
	 * deleted.
	 */
	deleteIfPlacement(
		messageId: string,
		expected: PlacementPredicate,
		mail: RemovedMail,
	): Promise<boolean>;
	listByMailbox(
		mailboxId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<MessageItem>>;
	listAllByMailbox(mailboxId: string): Promise<MessageItem[]>;
	/**
	 * The mail in all folders of these accounts, in the order the rows were made.
	 * A mail keeps its place when it moves, so no page misses mail that was there
	 * at the first one. A mail that arrives gets in at the end, or gets the place
	 * of a last mail that has gone, which can be behind the token. Each page that
	 * holds mail has a token, because more can arrive; the first empty page is the
	 * end.
	 */
	listByAccounts(
		accountIds: readonly string[],
		options?: { limit?: number; continuationToken?: string | undefined },
	): Promise<ResultList<AccountMail>>;
	/**
	 * The mail of this account and of the person it belongs to that no folder leads
	 * to. A page can be empty and still have a token.
	 */
	listWithoutFolder(
		account: { accountConfigId: string; accountId: string },
		options?: { limit?: number; continuationToken?: string | undefined },
	): Promise<ResultList<MailWithoutFolder>>;
	/** Delete these mails with all that hangs off them, each only while no folder leads to it. */
	deleteWithoutFolder(messageIds: string[]): Promise<void>;
	/**
	 * Mail of this account that has been without its text for longer than
	 * `lateAfterMs`, in folders that can be read now. Leaves out mail that is
	 * quarantined, and mail with a Body warning that is newer than that, or that began
	 * when the mail was late already and has a failed round: asking for a late text
	 * starts its warning over, and without a failed round that request got lost.
	 */
	listWithoutText(
		account: { accountConfigId: string; accountId: string },
		options: { lateAfterMs: number; limit: number },
	): Promise<MailWithoutText[]>;
	/**
	 * Every row in this folder, and every row a move or delete of our own is
	 * taking out of it, as one read: a row that settles meanwhile is never missed.
	 * With a `uid`, only the rows that carry it.
	 */
	listAllInOrLeaving(mailboxId: string, uid?: number): Promise<MessageItem[]>;
	/**
	 * The first `limit` UIDs above `after`, in order, of the `active` rows whose own
	 * UID is one of this folder.
	 */
	listUids(mailboxId: string, after: number, limit: number): Promise<number[]>;
	/**
	 * Whether a move, copy or delete of our own that has not settled takes a mail
	 * into or out of this folder. Does not see a copy that is still to be made of
	 * a mail in it: `listWaitingCopies` does.
	 */
	hasPlacementOnTheWay(mailboxId: string): Promise<boolean>;
	/**
	 * Every row of this account that waits for its copy to be made on the server, also
	 * in a folder that is gone: its job still has to say that the copy was not made.
	 */
	listWaitingCopies(accountId: string): Promise<MessageItem[]>;
	/**
	 * Claim the mails of these rows right before they are erased (imap-mutations
	 * R3). A mail is claimed with all its rows or not at all: every row that
	 * stands in the folder with its UID, or is on its way out of it, has to be one
	 * of `rows`, still `deleting` and unwritten since the caller read it. Resolves
	 * with the rows it claimed.
	 */
	claimForErase(
		mailboxId: string,
		rows: ReadonlyArray<Pick<MessageItem, "messageId" | "uid" | "updatedAt">>,
	): Promise<MessageItem[]>;
	/**
	 * {@link deleteIfPlacement} for the rows of mail that is no longer in this folder,
	 * each only while it still stands there at that UID.
	 */
	deleteErased(
		mailboxId: string,
		rows: ReadonlyArray<Pick<MessageItem, "messageId" | "uid">>,
		mail: RemovedMail,
	): Promise<void>;
	/**
	 * Rows whose own UID is one of these in this folder. Skips a row whose UID
	 * still belongs to the folder it is moving out of, a move that names no source,
	 * and a `deleted` row.
	 */
	listByUids(mailboxId: string, uids: number[]): Promise<MessageItem[]>;
	/**
	 * Where the `active` rows of {@link listByUids} stand, highest UID first. Any number
	 * of rows can have the UID 0, so this reads the first `limit`.
	 */
	listActivePlacements(
		mailboxId: string,
		uids: readonly number[],
		limit: number,
	): Promise<RowPlacement[]>;
	/**
	 * Rows of this account with one of these Date values, and the rows that hold
	 * one of these ids whatever their Date, so one read also says which ids are
	 * taken. A row whose folder has no row any more comes only by its id, because
	 * nothing else says which account it is of.
	 */
	listIdentityCandidates(
		accountConfigId: string,
		accountId: string,
		sentDates: number[],
		messageIds: string[],
	): Promise<IdentityCandidate[]>;
	/**
	 * Rows `moving` or `deleting` that nothing has written since `untouchedSince`.
	 * A move belongs to its source folder, and to its destination once that is gone.
	 * They include the moves that name no source: uid-0 copies, and the rows whose
	 * source an earlier release cleared.
	 */
	listStrandedPlacements(
		mailboxIds: readonly string[],
		untouchedSince: number,
	): Promise<MessageItem[]>;
	/** Active rows of a Junk folder from `fromEmail` that nothing has placed (no spam report, no user move, no Remit move), highest uid first. */
	listSenderJunk(
		junkMailboxId: string,
		fromEmail: string,
		limit: number,
	): Promise<MessageItem[]>;
	/** Write a placement decision only while the row still matches `expected`. Resolves `false` when it did not and nothing was written. */
	recordPlacementIf(
		messageId: string,
		expected: PlacementPredicate,
		decided: Pick<
			UpdateMessageInput,
			"placementDecidedAt" | "placementVerdict"
		>,
	): Promise<boolean>;
	/**
	 * Examined mail in `mailboxIds` that arrived on or after `since`, grouped
	 * by category and confident label, plus its spam reports no confident junk
	 * score predicted, its spam verdicts per arrival day (days counted at
	 * `utcOffsetMinutes`) and its spam scores per band.
	 */
	countClassifiedSince(
		mailboxIds: string[],
		since: number,
		utcOffsetMinutes: number,
	): Promise<
		Pick<
			ClassifierStatsItem,
			"byCategory" | "byLabel" | "spamByDay" | "spamScoreBands"
		> &
			Pick<ClassifierStatsItem["corrections"], "spamReportedNotJunk">
	>;
	describe(messageId: string): Promise<MessageDescription>;
	/** Where the server has these mails, and where they are listed. */
	placesOf(messageIds: readonly string[]): Promise<MailPlace[]>;
	/**
	 * List a mail in another folder. That is all a move writes: the server still has the
	 * mail where the row says. Only while `from` lists it, no erase of it was confirmed
	 * and neither folder is being deleted. Resolves `false` when nothing was written.
	 */
	listIn(
		messageId: string,
		from: string,
		to: string,
		reason?: MoveReason,
	): Promise<boolean>;
	/**
	 * The mails of these folders whose move or erase waits for an answer, written last
	 * at `since` or before. Their clock starts again, so another call doesn't get them.
	 */
	takeWaiting(
		mailboxIds: readonly string[],
		since: number,
	): Promise<MailPlace[]>;
	/** The server moved a mail. Its listing stays as the person wants it by now. */
	saveMoved(
		messageId: string,
		from: Pick<MailPlace, "mailboxId" | "uid">,
		to: Pick<MailPlace, "mailboxId" | "uid">,
	): Promise<boolean>;
	/**
	 * The mail is no longer where its row says, and the server didn't say more. So no
	 * change waits any more, and the rounds of the folders find the mail or remove it.
	 */
	leaveToRounds(place: MailPlace): Promise<void>;
	/**
	 * List a mail where the server has it, while `listedIn` still lists it. `notMade`
	 * says which change the person hears was not made.
	 */
	listBack(
		messageId: string,
		listedIn: string,
		notMade: "none" | "move" | "delete",
	): Promise<boolean>;
	/**
	 * Take confirmed mails off the list, so that the next erase of this folder takes
	 * them. Only those that the folder lists and the server has there. Resolves with
	 * their ids. A mail that the server shows elsewhere later is listed again.
	 */
	hide(mailboxId: string, messageIds: readonly string[]): Promise<string[]>;
	/** The mails of this folder whose erase was confirmed, see {@link hide}. */
	listHidden(mailboxId: string): Promise<MailPlace[]>;
	updateUid(
		messageId: string,
		newUid: number,
		newMailboxId: string,
	): Promise<MessageItem>;
	/**
	 * Move the row's placement from the state the caller read to the state it
	 * decided on, as one conditional write (imap-mutations R3). The only writer
	 * of `mailboxId`, `status`, `syncStatus`, `abandonedMutation`,
	 * `originalMailboxId` and `originalUid`, apart from the settle in
	 * {@link updateUid} and the claim in {@link saveSighted} — so a placement
	 * written without a predicate is a type error rather than a convention.
	 *
	 * Resolves with the written row when the predicate matched, and with
	 * `undefined` when it did not — someone else won, or the row is gone. The
	 * loser re-reads and re-decides; it never blind-retries and never writes
	 * anyway.
	 */
	transitionPlacement(
		messageId: string,
		expected: PlacementPredicate,
		next: PlacementTransitionInput,
	): Promise<MessageItem | undefined>;
	/**
	 * Store a sighted mail on the row it was identified as: the row's placement
	 * and everything stored about the mail, in one commit. The claim goes first
	 * and every other write holds only while the row stands where the mail was
	 * sighted, so a round that lost the row to another writes nothing of its mail
	 * on it. A row that moves takes its thread listings along.
	 *
	 * Resolves `undefined` when the row is elsewhere and nothing was written.
	 */
	saveSighted(write: SightedMailWrite): Promise<MessageItem | undefined>;
	/**
	 * Store the flags that a sync read, in the flags of the mail and in the list,
	 * in one commit and only while the row stands where they were read. Resolves
	 * `false` when it doesn't and nothing was written.
	 */
	saveServerFlags(write: ServerFlagsWrite): Promise<boolean>;
	/**
	 * Every row whose UID this folder gave out: the rows that stand in it, and
	 * the rows a move or delete of our own is taking out of it. A row without a UID
	 * is one of them, unless it is a copy that still has to be made.
	 */
	listRowsToRebuild(
		mailboxId: string,
		options?: { limit?: number; continuationToken?: string | undefined },
	): Promise<ResultList<RowToRebuild>>;
	/**
	 * Give rows the UIDs their mail has now in this folder, each only while it
	 * still carries the UID the caller read, in the message row and its listings.
	 * It changes no other part of the placement, so a move or delete in flight
	 * stays in flight. `newUid: 0` leaves a row without a UID: nobody could tell
	 * which mail in the folder is its own.
	 */
	renumberUids(
		mailboxId: string,
		rows: ReadonlyArray<{ messageId: string; uid: number; newUid: number }>,
	): Promise<void>;
}
