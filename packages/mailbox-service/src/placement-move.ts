import { randomUUID } from "node:crypto";
import type {
	IAddressRepository,
	IMailboxRepository,
	IMailboxSpecialUseRepository,
	IMessagePlacementMoveRepository,
	IMessageRepository,
	IThreadMessageRepository,
	QueueProducer,
} from "@remit/data-ports";
import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import type { PlacementUpdate } from "./place-message.js";
import {
	awaitsMoveBetween,
	isPlacementUnsettled,
	waitForPlacementToSettle,
} from "./placement-settled.js";
import { sideBySide } from "./side-by-side.js";

/**
 * Event the reconciler (imap-worker `handlePlacementMovePush`) drains. Carries
 * ONLY our own message id — never a UID (epic #1281 invariant 1). The UID is
 * resolved fresh from the Message row at push time, so the event stays valid
 * across any amount of queue delay or an unrelated UIDVALIDITY rebuild
 * (#1272).
 */
export interface PlacementMovePushEvent {
	type: "PLACEMENT_MOVE_PUSH";
	eventId: string;
	timestamp: number;
	accountId: string;
	accountConfigId: string;
	messageId: string;
}

/** Whether a filing happened. `refused` names a destination outside the message's account. */
export type PlacementMoveOutcome = "filed" | "skipped" | "refused";

export interface PlacementMoveLogger {
	info(obj: Record<string, unknown>, msg: string): void;
	error(obj: Record<string, unknown>, msg: string): void;
}

const noopLogger: PlacementMoveLogger = {
	info: () => {},
	error: () => {},
};

export interface PlacementMoveConfig {
	messageService: IMessageRepository;
	threadMessageService: IThreadMessageRepository;
	markerService: IMessagePlacementMoveRepository;
	addressService: IAddressRepository;
	/**
	 * Required, not optional: this mover carries automatic spam placement, and
	 * one built without the folder-role seam would silently leave the sender of
	 * every auto-filed spam suggestible in the compose picker.
	 */
	mailboxSpecialUseService: IMailboxSpecialUseRepository;
	mailboxService: Pick<IMailboxRepository, "resolveAccountId">;
	queue: QueueProducer<PlacementMovePushEvent>;
	logger?: PlacementMoveLogger;
	moveSettleTimeoutMs?: number;
	moveSettlePollMs?: number;
}

const DEFAULT_MOVE_SETTLE_TIMEOUT_MS = 5_000;
const DEFAULT_MOVE_SETTLE_POLL_MS = 250;

/**
 * Local-first mover for a classification-driven placement move (issue #1271,
 * epic #1281). Distinct from {@link MessageMoveService} (user-initiated
 * moves/deletes/copies), which is untouched by this fix — the epic's UID
 * staleness invariant (1) only applies to the NEW reconciler this class
 * feeds; generalizing it to every move type is out of scope here.
 *
 * Ordering is the fix: every step below (marker, ThreadMessage, Message row,
 * SQS enqueue) completes — or the whole call rejects — BEFORE the caller
 * (`BodySyncService.storeStreamedBody`) writes `bodyStorageKey`. A rejection
 * here therefore always happens before the body-sync skip-guard can trip, so
 * a retry reprocesses the message from scratch. Nothing here is swallowed —
 * let it crash, same as any other infra failure (an SQS enqueue failure is a
 * serious operational failure, not a routine blip: it propagates so a
 * repeated failure reaches the alarmed message-mgmt DLQ, never absorbed).
 *
 * Recovery is driven by the marker's explicit state engine (`pending ->
 * queued -> processing -> processed`, `MessagePlacementMoveState`), and for a
 * `pending` marker by the folder of the row too. The marker is stored before
 * the row moves: a row still in the source folder has the whole move ahead of
 * it, any other row only lacks the enqueue. Comparing the location against the
 * requested destination alone cannot tell "already confirmed" apart from "local
 * move landed but the enqueue never did". A retry always re-fetches the marker
 * and drives it forward from whichever state it is actually in.
 */
export class PlacementMoveService {
	private messageService: IMessageRepository;
	private threadMessageService: IThreadMessageRepository;
	private markerService: IMessagePlacementMoveRepository;
	private addressService: IAddressRepository;
	private mailboxSpecialUseService: IMailboxSpecialUseRepository;
	private mailboxService: Pick<IMailboxRepository, "resolveAccountId">;
	private queue: QueueProducer<PlacementMovePushEvent>;
	private log: PlacementMoveLogger;
	private moveSettleTimeoutMs: number;
	private moveSettlePollMs: number;

	constructor(config: PlacementMoveConfig) {
		this.messageService = config.messageService;
		this.threadMessageService = config.threadMessageService;
		this.markerService = config.markerService;
		this.addressService = config.addressService;
		this.mailboxSpecialUseService = config.mailboxSpecialUseService;
		this.mailboxService = config.mailboxService;
		this.queue = config.queue;
		this.log = config.logger ?? noopLogger;
		this.moveSettleTimeoutMs =
			config.moveSettleTimeoutMs ?? DEFAULT_MOVE_SETTLE_TIMEOUT_MS;
		this.moveSettlePollMs =
			config.moveSettlePollMs ?? DEFAULT_MOVE_SETTLE_POLL_MS;
	}

	/** `decided` says why Remit moves the message, and is stored with the move. */
	moveMessage = async (
		accountConfigId: string,
		messageId: string,
		destinationMailboxId: string,
		accountId: string,
		expectedSourceMailboxId: string,
		decided?: PlacementUpdate,
	): Promise<PlacementMoveOutcome> => {
		let message = await this.messageService.get(messageId);

		// Recovery: a marker already exists for THIS message and destination —
		// from an earlier (possibly partially-failed) call. Its state decides what
		// happens next. The marker is stored before the row moves, so a pending
		// marker whose row is still in the source folder belongs to a call that
		// broke in between: that move is made below, as a fresh one.
		const existingMarker = await this.markerService.find(messageId);
		if (
			existingMarker &&
			existingMarker.destinationMailboxId === destinationMailboxId &&
			!(
				existingMarker.state === "pending" &&
				message.mailboxId === existingMarker.sourceMailboxId
			)
		) {
			if (existingMarker.state === "pending") {
				// Local move + marker already committed; the addresses and the
				// enqueue may be missing (or a further retry after the enqueue
				// itself failed again). Drive the SAME marker forward — never
				// re-derive the local move, which already happened.
				await this.reconcileAddresses(accountConfigId, messageId);
				await this.enqueuePush({ accountId, accountConfigId, messageId });
				await this.markerService.updateState(messageId, "queued");
				this.log.info(
					{ messageId, accountId, destinationMailboxId },
					"Pending marker survived an earlier enqueue failure; re-enqueued and advanced to queued",
				);
			}
			// queued / processing / processed already has its own driver in
			// flight (the SQS message, or the reconciler currently running) —
			// nothing to do here either way.
			return "filed";
		}

		// A different destination, decided while an earlier move is still
		// unconfirmed (issue #496): the row names that move's destination but its
		// `uid` still belongs to the folder before it, so a marker bound to the
		// pair as it stands sends the reconciler to move the destination folder's
		// OWN message at that uid. Wait for the earlier move to confirm and bind
		// to the settled row (docs/architecture/imap-mutations.md R2). Blocking is
		// cheap — a move settles in well under a second — and on timeout the
		// dependent write is simply not made.
		// A delete in flight is not a move to wait out: the user has asked for the
		// message to go, and a classification filing behind it has nothing left to
		// file. Skipping is the answer, and it is a clean one — throwing would
		// burn the ceiling and then drive an ordinary sequence toward the DLQ.
		// A deleting row waits for no move, so a marker that a broken call left
		// goes too: removing the row would not remove it.
		if (message.status === MessageStatus.deleting) {
			await this.markerService.delete(messageId);
			this.log.info(
				{ messageId, accountId, destinationMailboxId },
				"Placement move not applied: this message is being deleted",
			);
			return "skipped";
		}

		if (isPlacementUnsettled(message)) {
			message = await waitForPlacementToSettle(this.messageService, messageId, {
				timeoutMs: this.moveSettleTimeoutMs,
				pollMs: this.moveSettlePollMs,
			});
			if (message.status === MessageStatus.deleting) {
				await this.markerService.delete(messageId);
				this.log.info(
					{ messageId, accountId, destinationMailboxId },
					"Placement move not applied: a delete claimed this message while the earlier move settled",
				);
				return "skipped";
			}
			if (isPlacementUnsettled(message)) {
				throw new Error(
					`Placement move for ${messageId} to ${destinationMailboxId} not applied: an earlier move has not settled`,
				);
			}
		}

		if (message.mailboxId !== expectedSourceMailboxId) {
			this.log.info(
				{
					messageId,
					accountId,
					expectedSourceMailboxId,
					mailboxId: message.mailboxId,
					destinationMailboxId,
				},
				"Placement move not applied: the message left the folder it was decided in",
			);
			return "skipped";
		}

		const sourceMailboxId = message.mailboxId;

		// Genuine no-op: nothing pending for this destination, and the message
		// is already there (a duplicate verdict recomputed after a confirmed
		// move).
		if (sourceMailboxId === destinationMailboxId) return "skipped";

		// IMAP has no MOVE between accounts, so a filing into a folder this
		// account does not own would only ever be handed back.
		if (
			(await this.mailboxService.resolveAccountId(destinationMailboxId)) !==
			accountId
		) {
			this.log.error(
				{
					alert: "placement_move_foreign_folder",
					messageId,
					accountId,
					sourceMailboxId,
					destinationMailboxId,
				},
				"Placement move refused: the destination is not a folder of this message's account",
			);
			return "refused";
		}

		// Fresh move. Strictly sequential — nothing here is parallel: the local
		// move (marker + ThreadMessage + Message row) fully commits BEFORE the
		// queue kick runs. `put` is idempotent and always resets `state` back to
		// `pending`, since a fresh decision starts a new lifecycle regardless of
		// what a stale row (different destination) held.
		await this.markerService.put({
			messageId,
			accountId,
			accountConfigId,
			sourceMailboxId,
			destinationMailboxId,
		});

		// The Message row first, the listing row after it — the order the user
		// move and the delete already use. A transition off the row the wait above
		// settled on (imap-mutations R3): this lane rides a standard queue that
		// the account's FIFO group does not order, so a user's own move or delete
		// can claim the row between that read and this write, and writing anyway
		// would stamp Remit's classification over a folder the user just chose,
		// with the old uid attached.
		//
		// Writing the listing row first meant a loser left the two disagreeing —
		// the listing showing the classification folder while the Message row sat
		// where the winner put it — and nothing routine reconciles that.
		//
		// The marker goes with the loss. It is the record that a move owes IMAP a
		// push, and this move is not happening, so leaving it would send the
		// reconciler after a placement nobody wrote and would inflate the folder
		// counts it predicts. Unless the row waits for a move between the same two
		// folders: a message has one marker, and the winner's push may need it.
		const filed = await this.messageService.transitionPlacement(
			messageId,
			{
				status: MessageStatus.active,
				mailboxId: sourceMailboxId,
				uid: message.uid,
			},
			{
				mailboxId: destinationMailboxId,
				status: MessageStatus.moving,
				syncStatus: MessageSyncStatus.pending,
				abandonedMutation: MessageMutation.none,
				originalMailboxId: sourceMailboxId,
				originalUid: message.uid,
				...decided,
			},
		);
		if (!filed) {
			const [current] = await this.messageService.get([messageId]);
			if (
				current &&
				awaitsMoveBetween(current, sourceMailboxId, destinationMailboxId)
			) {
				// Another filing or the user's own move; the row does not say which.
				// Only the push, not the state: the winner's push can be working on
				// the marker or have dropped it already. A user's move does not know
				// about the marker, so this push is what drops it then.
				await this.enqueuePush({ accountId, accountConfigId, messageId });
				this.log.info(
					{ messageId, accountId, sourceMailboxId, destinationMailboxId },
					"Another move between the same two folders claimed this message first; marker kept for the IMAP push",
				);
				return "filed";
			}
			await this.markerService.delete(messageId);
			this.log.info(
				{ messageId, accountId, sourceMailboxId, destinationMailboxId },
				"Placement move not applied: something else claimed this message's placement first",
			);
			return "skipped";
		}

		await this.updateThreadMessageMailbox(
			accountConfigId,
			messageId,
			destinationMailboxId,
		);

		await this.reconcileAddresses(accountConfigId, messageId);

		// The queue kick is a serious operational step, not a routine one — a
		// failure here MUST propagate (never swallowed): the marker stays
		// `pending`, the surrounding body-sync call fails, SQS redelivers, and
		// a repeated failure reaches the alarmed message-mgmt DLQ. The state
		// engine makes this *recoverable* (the recovery branch above drives a
		// surviving `pending` marker forward on the next call) — it must never
		// make it *quiet*.
		await this.enqueuePush({ accountId, accountConfigId, messageId });
		await this.markerService.updateState(messageId, "queued");

		this.log.info(
			{ messageId, accountId, sourceMailboxId, destinationMailboxId },
			"Placement move applied locally; pending marker queued for IMAP push",
		);
		return "filed";
	};

	/**
	 * A job over many mails that was cut off no longer finds a mail that already
	 * left its folder. This has each such move pushed, whichever run started it.
	 * A mail that is still in its folder is left to the run that finds it there.
	 * Only the push, not the state: an earlier push can have dropped the marker by
	 * now, and a push of a pending marker also sets the addresses right.
	 */
	finishStartedMoves = async (accountIds: readonly string[]): Promise<void> => {
		const markers = await this.markerService.listByAccountIds(accountIds);
		const pending = markers.filter(({ state }) => state === "pending");
		const messages = await this.messageService.get(
			pending.map(({ messageId }) => messageId),
		);
		const folderOf = new Map(
			messages.map(({ messageId, mailboxId }) => [messageId, mailboxId]),
		);
		await sideBySide(
			pending.filter(
				(marker) =>
					folderOf.get(marker.messageId) === marker.destinationMailboxId,
			),
			(marker) =>
				this.enqueuePush({
					accountId: marker.accountId,
					accountConfigId: marker.accountConfigId,
					messageId: marker.messageId,
				}),
		);
	};

	private updateThreadMessageMailbox = async (
		accountConfigId: string,
		messageId: string,
		destinationMailboxId: string,
	): Promise<void> => {
		const threadMessage = await this.threadMessageService.getByMessageId(
			accountConfigId,
			messageId,
		);

		await this.threadMessageService.update(
			threadMessage.accountConfigId,
			threadMessage.threadMessageId,
			{ mailboxId: destinationMailboxId },
			{
				composites: {
					sentDate: threadMessage.sentDate,
					mailboxId: threadMessage.mailboxId,
					isRead: threadMessage.isRead,
					isDeleted: threadMessage.isDeleted,
					hasStars: threadMessage.hasStars,
					hasAttachment: threadMessage.hasAttachment,
				},
			},
		);
	};

	private reconcileAddresses = async (
		accountConfigId: string,
		messageId: string,
	): Promise<void> => {
		await this.addressService.reconcileJunkOnlyForMessage(
			messageId,
			await this.mailboxSpecialUseService.resolveJunkRolesForConfig(
				accountConfigId,
			),
		);
	};

	private enqueuePush = async (params: {
		accountId: string;
		accountConfigId: string;
		messageId: string;
	}): Promise<void> => {
		const event: PlacementMovePushEvent = {
			type: "PLACEMENT_MOVE_PUSH",
			eventId: randomUUID(),
			timestamp: Date.now(),
			...params,
		};
		await this.queue.send({ body: event });
	};
}
