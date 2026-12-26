import { randomUUID } from "node:crypto";
import type {
	IAddressRepository,
	IMailboxRepository,
	IMailboxSpecialUseRepository,
	IMessagePlacementMoveRepository,
	IMessageRepository,
	QueueProducer,
} from "@remit/data-ports";
import type { JunkRoleMailboxes } from "@remit/data-ports/folder-role";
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
import { inGroups, outcomesOf } from "./side-by-side.js";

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

/** `decided` says why Remit moves the message, and is stored with the move. */
type Filing = [
	messageId: string,
	destinationMailboxId: string,
	accountId: string,
	expectedSourceMailboxId: string,
	decided?: PlacementUpdate,
];

/** A move that is stored, and whose push has yet to reach the queue. */
interface OwedPush {
	event: Pick<
		PlacementMovePushEvent,
		"accountId" | "accountConfigId" | "messageId"
	>;
	/** Whether the marker goes to `queued` once the push is on the queue. */
	advancesMarker: boolean;
}

interface Started<Outcome> {
	outcome: Outcome;
	push?: OwedPush;
}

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
 * Ordering is the fix: every step below (marker, Message row with its listing,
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

	moveMessage = async (
		accountConfigId: string,
		...filing: Filing
	): Promise<PlacementMoveOutcome> => {
		const junkRoles = () => this.junkRolesOf(accountConfigId);
		const [outcome] = outcomesOf(
			await this.startAndPush([filing], () =>
				this.file(accountConfigId, junkRoles, ...filing),
			),
		);
		return outcome;
	};

	/**
	 * The moves of a bulk job. `handle` does what a mail needs before its move,
	 * and then moves it, as its last step. The junk folders are read once for the
	 * whole job, before the first move.
	 */
	moveSideBySide = async <Mail, Outcome>(
		accountConfigId: string,
		mails: readonly Mail[],
		handle: (
			mail: Mail,
			move: (...filing: Filing) => Promise<PlacementMoveOutcome>,
		) => Promise<Outcome>,
	): Promise<PromiseSettledResult<Outcome>[]> => {
		const roles = await this.junkRolesOf(accountConfigId);
		return this.startAndPush(mails, async (mail) => {
			let push: OwedPush | undefined;
			const outcome = await handle(mail, async (...filing) => {
				const filed = await this.file(
					accountConfigId,
					async () => roles,
					...filing,
				);
				push = filed.push;
				return filed.outcome;
			});
			return { outcome, push };
		});
	};

	/**
	 * Starts the moves of a group side by side and puts their pushes on the queue
	 * in one batch. Only then do their markers go to `queued`: a push that the
	 * queue refused, or a job that was cut off, leaves the marker at `pending`,
	 * and that is what a next run finishes.
	 *
	 * The queue kick is a serious operational step, not a routine one. A refusal
	 * is never swallowed: it is the outcome of its mail, and `moveMessage` throws
	 * it, so the surrounding body-sync call fails, SQS redelivers, and a repeated
	 * failure reaches the alarmed message-mgmt DLQ.
	 */
	private startAndPush = <Mail, Outcome>(
		mails: readonly Mail[],
		start: (mail: Mail) => Promise<Started<Outcome>>,
	): Promise<PromiseSettledResult<Outcome>[]> =>
		inGroups(mails, async (group) => {
			const started = await Promise.allSettled(
				group.map((mail) => start(mail)),
			);
			const owed = started.flatMap((end) =>
				end.status === "fulfilled" && end.value.push ? [end.value.push] : [],
			);
			const sending =
				owed.length > 0
					? this.queue.sendBatch(
							owed.map(({ event }) => ({ body: this.pushOf(event) })),
						)
					: undefined;
			return Promise.allSettled(
				started.map(async (end) => {
					if (end.status === "rejected") throw end.reason;
					const { outcome, push } = end.value;
					if (!push || !sending) return outcome;
					const { refused } = await sending;
					if (refused.has(owed.indexOf(push))) {
						throw new Error("The queue refused the push of a placement move");
					}
					if (push.advancesMarker) {
						await this.markerService.updateState(
							push.event.messageId,
							"queued",
						);
					}
					return outcome;
				}),
			);
		});

	/** The move itself, up to the push it owes the mail server. */
	private file = async (
		accountConfigId: string,
		junkRoles: () => Promise<JunkRoleMailboxes>,
		...[
			messageId,
			destinationMailboxId,
			accountId,
			expectedSourceMailboxId,
			decided,
		]: Filing
	): Promise<Started<PlacementMoveOutcome>> => {
		const event = { accountId, accountConfigId, messageId };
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
				await this.addressService.reconcileJunkOnlyForMessage(
					messageId,
					await junkRoles(),
				);
				this.log.info(
					{ messageId, accountId, destinationMailboxId },
					"Pending marker survived an earlier enqueue failure; its push goes to the queue again",
				);
				return { outcome: "filed", push: { event, advancesMarker: true } };
			}
			// queued / processing / processed already has its own driver in
			// flight (the SQS message, or the reconciler currently running) —
			// nothing to do here either way.
			return { outcome: "filed" };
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
			return { outcome: "skipped" };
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
				return { outcome: "skipped" };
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
			return { outcome: "skipped" };
		}

		const sourceMailboxId = message.mailboxId;

		// Genuine no-op: nothing pending for this destination, and the message
		// is already there (a duplicate verdict recomputed after a confirmed
		// move).
		if (sourceMailboxId === destinationMailboxId) return { outcome: "skipped" };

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
			return { outcome: "refused" };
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

		// The Message row and its listing in one write, so a call that breaks off
		// never leaves the mail in one folder and its listing in another. A
		// transition off the row the wait above settled on (imap-mutations R3):
		// this lane rides a standard queue that the account's FIFO group does not
		// order, so a user's own move or delete can claim the row between that read
		// and this write, and writing anyway would stamp Remit's classification
		// over a folder the user just chose, with the old uid attached.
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
				stayingMailboxIds: [sourceMailboxId, destinationMailboxId],
			},
			{
				mailboxId: destinationMailboxId,
				status: MessageStatus.moving,
				syncStatus: MessageSyncStatus.pending,
				abandonedMutation: MessageMutation.none,
				originalMailboxId: sourceMailboxId,
				originalUid: message.uid,
				listedAt: { mailboxId: destinationMailboxId, uid: message.uid },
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
				this.log.info(
					{ messageId, accountId, sourceMailboxId, destinationMailboxId },
					"Another move between the same two folders claimed this message first; marker kept for the IMAP push",
				);
				return { outcome: "filed", push: { event, advancesMarker: false } };
			}
			await this.markerService.delete(messageId);
			this.log.info(
				{ messageId, accountId, sourceMailboxId, destinationMailboxId },
				"Placement move not applied: something else claimed this message's placement first",
			);
			return { outcome: "skipped" };
		}

		await this.addressService.reconcileJunkOnlyForMessage(
			messageId,
			await junkRoles(),
		);

		this.log.info(
			{ messageId, accountId, sourceMailboxId, destinationMailboxId },
			"Placement move applied locally; its push goes to the queue next",
		);
		return { outcome: "filed", push: { event, advancesMarker: true } };
	};

	/**
	 * A job over many mails that was cut off no longer finds a mail that already
	 * left its folder. This has each such move pushed, whichever run started it.
	 * A mail that is still in its folder is left to the run that finds it there.
	 *
	 * The mail is listed again where it is, because the cut-off can have come
	 * before the search index knew. Only the push, not the state: an earlier push
	 * can have dropped the marker by now, and a push of a pending marker also sets
	 * the addresses right.
	 */
	finishStartedMoves = async (accountIds: readonly string[]): Promise<void> => {
		const markers = await this.markerService.listByAccountIds(accountIds);
		const pending = markers.filter(({ state }) => state === "pending");
		const messages = await this.messageService.get(
			pending.map(({ messageId }) => messageId),
		);
		const rowOf = new Map(messages.map((row) => [row.messageId, row]));
		const ended = await this.startAndPush(pending, async (marker) => {
			const { accountId, accountConfigId, messageId } = marker;
			const mailboxId = marker.destinationMailboxId;
			const row = rowOf.get(messageId);
			if (row?.mailboxId !== mailboxId) return { outcome: undefined };
			const { uid } = row;
			await this.messageService.transitionPlacement(
				messageId,
				{ status: MessageStatus.moving, mailboxId, uid },
				{ listedAt: { mailboxId, uid } },
			);
			return {
				outcome: undefined,
				push: {
					event: { accountId, accountConfigId, messageId },
					advancesMarker: false,
				},
			};
		});
		outcomesOf(ended);
	};

	private junkRolesOf = (accountConfigId: string): Promise<JunkRoleMailboxes> =>
		this.mailboxSpecialUseService.resolveJunkRolesForConfig(accountConfigId);

	private pushOf = (params: OwedPush["event"]): PlacementMovePushEvent => ({
		type: "PLACEMENT_MOVE_PUSH",
		eventId: randomUUID(),
		timestamp: Date.now(),
		...params,
	});
}
