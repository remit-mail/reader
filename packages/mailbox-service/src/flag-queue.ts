import type {
	IMessageFlagRepository,
	IMessageRepository,
	IThreadMessageRepository,
	MessageFlagPushItem,
	MessageItem,
} from "@remit/data-ports";
import { NotFoundError } from "@remit/data-ports/errors";
import { MessageSystemFlag, StarColor } from "@remit/domain-enums";
import type { FlagPushOperationValue, FlagPushService } from "./flag-push.js";

/**
 * StarColor type derived from the StarColor const object
 */
type StarColorValue = (typeof StarColor)[keyof typeof StarColor];

type FlippedFlag =
	| typeof MessageSystemFlag.Seen
	| typeof MessageSystemFlag.Flagged;

/**
 * Logger interface
 */
export interface FlagQueueLogger {
	info(obj: Record<string, unknown>, msg: string): void;
	error(obj: Record<string, unknown>, msg: string): void;
}

const noopLogger: FlagQueueLogger = {
	info: () => {},
	error: () => {},
};

/**
 * Input for updateFlags API method
 */
export interface UpdateFlagsInput {
	isRead?: boolean;
	isStarred?: boolean;
	starColor?: StarColorValue;
}

/**
 * Result of updateFlags API method
 */
export interface UpdateFlagsResult {
	messageId: string;
	isRead: boolean;
	isStarred: boolean;
}

/**
 * Configuration for FlagQueueService
 */
export interface FlagQueueConfig {
	messageFlagService: IMessageFlagRepository;
	messageService: IMessageRepository;
	threadMessageService: IThreadMessageRepository;
	flagPushService: FlagPushService;
	logger?: FlagQueueLogger;
}

/**
 * Service for marking messages as read/unread/starred, local-first with a
 * durable pending-flag marker (issue #1273, epic #1281).
 *
 * Every flip below follows the SAME sequence: persist the pending marker
 * FIRST via {@link FlagPushService.flip} (the durable record IMAP still owes
 * this push), THEN apply locally (MessageFlag + ThreadMessage), THEN wake the
 * worker ({@link FlagPushService.wake}). The marker write is what makes the user's
 * intent durable — not the enqueue, which may fail freely (see
 * `FlagPushService`'s own doc) — and writing it first means a crash before
 * the local write leaves an unapplied local flip behind an already-durable
 * marker, never a flipped flag with no marker (review finding on #1292;
 * mirrors #1289's `PlacementMoveService.moveMessage` ordering). This class
 * therefore no longer touches
 * `Mailbox.unseenCount` at all: that field is a pure projection, recomputed
 * only from IMAP (`doc/rules/data-flow.md`); the displayed count is adjusted
 * at READ TIME from pending markers (`applyPendingMoveCountPrediction`,
 * `packages/backend/src/derive/pendingMoveCounts.ts`).
 *
 * The service updates BOTH entities locally:
 * - ThreadMessage.isRead / hasStars / star: what the person sees, and what decides
 *   whether a flip changes anything
 * - MessageFlag: the flags the API returns
 */
export class FlagQueueService {
	private messageFlagService: IMessageFlagRepository;
	private messageService: IMessageRepository;
	private threadMessageService: IThreadMessageRepository;
	private flagPushService: FlagPushService;
	private log: FlagQueueLogger;

	constructor(config: FlagQueueConfig) {
		const {
			messageFlagService,
			messageService,
			threadMessageService,
			flagPushService,
		} = config;
		this.messageFlagService = messageFlagService;
		this.messageService = messageService;
		this.threadMessageService = threadMessageService;
		this.flagPushService = flagPushService;
		this.log = config.logger ?? noopLogger;
	}

	/**
	 * Update ThreadMessage.isRead for ALL ThreadMessages matching this messageId.
	 *
	 * A message can exist in multiple mailboxes (e.g., inbox and archive), so we
	 * must update all instances to keep the isRead status consistent.
	 *
	 * The `composites` map carries the CURRENT values of every attribute that
	 * participates in a sort key. ElectroDB uses them for the conditional check
	 * on the existing row and combines them with `set()` to recompute the new
	 * sort keys. Passing the NEW `isRead` value here would make the conditional
	 * check fail (existing row still has the old value) and the patch would be
	 * misreported as NotFoundError, silently dropping the update.
	 *
	 * Handles race condition where ThreadMessage may be deleted between find and update.
	 */
	private updateThreadMessageIsRead = async (
		accountConfigId: string,
		messageId: string,
		isRead: boolean,
	): Promise<void> => {
		const threadMessages = await this.threadMessageService.findAllByMessageId(
			accountConfigId,
			messageId,
		);
		if (threadMessages.length === 0) {
			this.log.info(
				{ messageId },
				"ThreadMessage not found for messageId - skipping isRead update",
			);
			return;
		}

		for (const threadMessage of threadMessages) {
			try {
				await this.threadMessageService.update(
					threadMessage.accountConfigId,
					threadMessage.threadMessageId,
					{ isRead },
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
				this.log.info(
					{ messageId, threadMessageId: threadMessage.threadMessageId, isRead },
					"Updated ThreadMessage.isRead",
				);
			} catch (err) {
				if (err instanceof NotFoundError) {
					this.log.info(
						{ messageId, threadMessageId: threadMessage.threadMessageId },
						"ThreadMessage deleted during update - skipping isRead update",
					);
					continue;
				}
				throw err;
			}
		}
	};

	/**
	 * Update ThreadMessage.hasStars and star color for ALL ThreadMessages matching this messageId.
	 *
	 * A message can exist in multiple mailboxes (e.g., inbox and archive), so we
	 * must update all instances to keep the star status consistent.
	 *
	 * Handles race condition where ThreadMessage may be deleted between find and update.
	 */
	private updateThreadMessageStars = async (
		accountConfigId: string,
		messageId: string,
		updates: { hasStars?: boolean; star?: StarColorValue },
	): Promise<void> => {
		if (Object.keys(updates).length === 0) return;

		const threadMessages = await this.threadMessageService.findAllByMessageId(
			accountConfigId,
			messageId,
		);
		if (threadMessages.length === 0) {
			this.log.info(
				{ messageId },
				"ThreadMessage not found for messageId - skipping star update",
			);
			return;
		}

		for (const threadMessage of threadMessages) {
			try {
				await this.threadMessageService.update(
					threadMessage.accountConfigId,
					threadMessage.threadMessageId,
					updates,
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
				this.log.info(
					{
						messageId,
						threadMessageId: threadMessage.threadMessageId,
						updates,
					},
					"Updated ThreadMessage stars",
				);
			} catch (err) {
				if (err instanceof NotFoundError) {
					this.log.info(
						{ messageId, threadMessageId: threadMessage.threadMessageId },
						"ThreadMessage deleted during update - skipping star update",
					);
					continue;
				}
				throw err;
			}
		}
	};

	/**
	 * Flip one flag field. Returns whether the list row has to change.
	 *
	 * - The marker is written first, so a crash never leaves a flip that the
	 *   server is not told about.
	 * - The list row decides whether anything changes, because it is what the
	 *   person sees. `message_flag` is written either way: a mail that an earlier
	 *   version stored can lack its flags.
	 * - A flip that changes nothing writes no marker, because the unread count
	 *   would be off by one until the marker clears.
	 */
	private flipFlag = async (
		accountId: string,
		accountConfigId: string,
		messageId: string,
		mailboxId: string,
		flagName: FlippedFlag,
		operation: FlagPushOperationValue,
	): Promise<boolean> => {
		const listing = await this.threadMessageService.findByMessageId(
			accountConfigId,
			messageId,
		);
		const present =
			flagName === MessageSystemFlag.Seen ? listing?.isRead : listing?.hasStars;
		const changes = (operation === "add") !== (present ?? false);

		if (changes) {
			await this.flagPushService.flip({
				accountId,
				accountConfigId,
				messageId,
				mailboxId,
				flagName,
				operation,
			});
		}

		if (operation === "add") {
			await this.messageFlagService.addFlag(messageId, flagName);
		} else {
			await this.messageFlagService.removeFlag(messageId, flagName);
		}

		return changes;
	};

	/** The marker, then what the app shows, then the wake-up. */
	private setRead = async (
		accountId: string,
		accountConfigId: string,
		{ messageId, mailboxId }: MessageItem,
		isRead: boolean,
	): Promise<boolean> => {
		const changed = await this.flipFlag(
			accountId,
			accountConfigId,
			messageId,
			mailboxId,
			MessageSystemFlag.Seen,
			isRead ? "add" : "remove",
		);
		if (changed) {
			await this.updateThreadMessageIsRead(accountConfigId, messageId, isRead);
			await this.flagPushService.wake({
				accountId,
				accountConfigId,
				messageId,
				flagName: MessageSystemFlag.Seen,
			});
		}
		return changed;
	};

	/**
	 * Mark a message as read (add \Seen flag).
	 * Updates MessageFlag, ThreadMessage.isRead, and persists a pending
	 * flag-push marker for IMAP sync.
	 *
	 * @param accountConfigId - The owning account config (tenant scope)
	 * @param messageId - The message to mark as read
	 * @param accountId - The account ID for the IMAP sync event
	 */
	markAsRead = async (
		accountConfigId: string,
		messageId: string,
		accountId: string,
	): Promise<void> => {
		const message = await this.messageService.get(messageId);

		const changed = await this.setRead(
			accountId,
			accountConfigId,
			message,
			true,
		);

		this.log.info(
			{ messageId, changed },
			"Marked message as read (local, push pending)",
		);
	};

	/**
	 * Mark a message as unread (remove \Seen flag).
	 * Updates MessageFlag, ThreadMessage.isRead, and persists a pending
	 * flag-push marker for IMAP sync.
	 *
	 * @param accountConfigId - The owning account config (tenant scope)
	 * @param messageId - The message to mark as unread
	 * @param accountId - The account ID for the IMAP sync event
	 */
	markAsUnread = async (
		accountConfigId: string,
		messageId: string,
		accountId: string,
	): Promise<void> => {
		const message = await this.messageService.get(messageId);

		const changed = await this.setRead(
			accountId,
			accountConfigId,
			message,
			false,
		);

		this.log.info(
			{ messageId, changed },
			"Marked message as unread (local, push pending)",
		);
	};

	/**
	 * Update message flags using API-friendly input format.
	 * Maps isRead/isStarred to IMAP flags and updates ThreadMessage accordingly.
	 *
	 * @param accountConfigId - The owning account config (tenant scope)
	 * @param messageId - The message to update
	 * @param accountId - The account ID for the IMAP sync event
	 * @param input - The flag updates to apply
	 * @returns The current flag state after updates
	 */
	updateFlags = async (
		accountConfigId: string,
		messageId: string,
		accountId: string,
		input: UpdateFlagsInput,
	): Promise<UpdateFlagsResult> => {
		const message = await this.messageService.get(messageId);

		// Handle isRead -> \Seen flag
		if (input.isRead !== undefined) {
			await this.setRead(accountId, accountConfigId, message, input.isRead);
		}

		// `hasStars` is the boolean of record (the byStarred index sort key) and
		// the server-side \Flagged keyword; `star` is its presentation colour,
		// whose absent state is the None sentinel. The two must never disagree,
		// whichever field the caller sent:
		//
		//   isStarred alone  → colour follows the boolean (standard colour on,
		//                      None off)
		//   starColor alone  → boolean follows the colour, so `none` unstars and
		//                      any real colour stars
		//   both             → isStarred decides the boolean, starColor the colour
		//
		// The \Flagged push follows the resulting boolean in every case, so a
		// colour-only request still reaches the server. `flipFlag` no-ops when the
		// flag already holds the desired state.
		if (input.isStarred !== undefined || input.starColor !== undefined) {
			const starred =
				input.isStarred ??
				(input.starColor ?? StarColor.None) !== StarColor.None;
			const color =
				input.starColor ?? (starred ? StarColor.Yellow : StarColor.None);

			const changed = await this.flipFlag(
				accountId,
				accountConfigId,
				messageId,
				message.mailboxId,
				MessageSystemFlag.Flagged,
				starred ? "add" : "remove",
			);

			// Update ThreadMessage hasStars and star color for ALL instances
			await this.updateThreadMessageStars(accountConfigId, messageId, {
				hasStars: starred,
				star: color,
			});
			if (changed) {
				await this.flagPushService.wake({
					accountId,
					accountConfigId,
					messageId,
					flagName: MessageSystemFlag.Flagged,
				});
			}
		}

		// Return current state
		const listing = await this.threadMessageService.findByMessageId(
			accountConfigId,
			messageId,
		);
		const isRead = listing?.isRead ?? false;
		const isStarred = listing?.hasStars ?? false;

		this.log.info(
			{ messageId, isRead, isStarred, input },
			"Updated message flags",
		);

		return { messageId, isRead, isStarred };
	};

	/**
	 * Show a mail again as it was before a change the mail server did not take.
	 * The caller drops the marker after this, so a worker that stops in between
	 * leaves a change that is still owed. A keyword has no local state to undo.
	 */
	undo = async (
		change: Pick<
			MessageFlagPushItem,
			"accountConfigId" | "messageId" | "flagName" | "operation"
		>,
	): Promise<void> => {
		const { accountConfigId, messageId, flagName } = change;
		if (
			flagName !== MessageSystemFlag.Seen &&
			flagName !== MessageSystemFlag.Flagged
		) {
			return;
		}

		const present = change.operation === "remove";
		if (present) {
			await this.messageFlagService.addFlag(messageId, flagName);
		} else {
			await this.messageFlagService.removeFlag(messageId, flagName);
		}

		if (flagName === MessageSystemFlag.Seen) {
			await this.updateThreadMessageIsRead(accountConfigId, messageId, present);
			return;
		}
		await this.updateThreadMessageStars(accountConfigId, messageId, {
			hasStars: present,
			star: present ? StarColor.Yellow : StarColor.None,
		});
	};
}
