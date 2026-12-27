import type {
	IMessageFlagPushRepository,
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

/** Whether the app shows this flag at a mail. A keyword such as `$Junk` shows nowhere. */
const isShown = (flagName: string): boolean =>
	flagName === MessageSystemFlag.Seen || flagName === MessageSystemFlag.Flagged;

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
	markerService: IMessageFlagPushRepository;
	flagPushService: FlagPushService;
	logger?: FlagQueueLogger;
}

/**
 * Marks a mail as read, unread or starred: the change is recorded for the mail
 * server, then shown in the app, then sent. The list row has what the person sees,
 * and `message_flag` has what the server said last. The unread count of a folder
 * stays the server's own, and `applyPendingMoveCountPrediction` adds what still waits.
 */
export class FlagQueueService {
	private messageFlagService: IMessageFlagRepository;
	private messageService: IMessageRepository;
	private threadMessageService: IThreadMessageRepository;
	private markerService: IMessageFlagPushRepository;
	private flagPushService: FlagPushService;
	private log: FlagQueueLogger;

	constructor(config: FlagQueueConfig) {
		const {
			messageFlagService,
			messageService,
			threadMessageService,
			markerService,
			flagPushService,
		} = config;
		this.messageFlagService = messageFlagService;
		this.messageService = messageService;
		this.threadMessageService = threadMessageService;
		this.markerService = markerService;
		this.flagPushService = flagPushService;
		this.log = config.logger ?? noopLogger;
	}

	/** A mail can be listed in more than one folder, and every row shows the same. */
	private showInList = async (
		accountConfigId: string,
		messageId: string,
		updates: { isRead?: boolean; hasStars?: boolean; star?: StarColorValue },
	): Promise<void> => {
		const rows = await this.threadMessageService.findAllByMessageId(
			accountConfigId,
			messageId,
		);
		for (const { threadMessageId } of rows) {
			await this.threadMessageService
				.update(accountConfigId, threadMessageId, updates)
				.catch((error: unknown) => {
					// The mail can go while its rows are written.
					if (!(error instanceof NotFoundError)) throw error;
				});
		}
	};

	/**
	 * Flip one flag field. Returns the marker when the list row has to change.
	 *
	 * - The marker is written first, so a crash never leaves a flip that the
	 *   server is not told about.
	 * - The list row decides whether anything changes, because it is what the
	 *   person sees.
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
	): Promise<MessageFlagPushItem | undefined> => {
		const listing = await this.threadMessageService.findByMessageId(
			accountConfigId,
			messageId,
		);
		const present =
			flagName === MessageSystemFlag.Seen ? listing?.isRead : listing?.hasStars;
		const changes = (operation === "add") !== (present ?? false);

		return changes
			? this.flagPushService.record({
					accountId,
					accountConfigId,
					messageId,
					mailboxId,
					flagName,
					operation,
				})
			: undefined;
	};

	/** The marker, then what the app shows, then the wake-up. */
	private setRead = async (
		accountId: string,
		accountConfigId: string,
		{ messageId, mailboxId }: MessageItem,
		isRead: boolean,
	): Promise<boolean> => {
		const marker = await this.flipFlag(
			accountId,
			accountConfigId,
			messageId,
			mailboxId,
			MessageSystemFlag.Seen,
			isRead ? "add" : "remove",
		);
		if (!marker) return false;
		await this.showInList(accountConfigId, messageId, { isRead });
		await this.send(marker);
		return true;
	};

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

			const marker = await this.flipFlag(
				accountId,
				accountConfigId,
				messageId,
				message.mailboxId,
				MessageSystemFlag.Flagged,
				starred ? "add" : "remove",
			);

			// Update ThreadMessage hasStars and star color for ALL instances
			await this.showInList(accountConfigId, messageId, {
				hasStars: starred,
				star: color,
			});
			if (marker) await this.send(marker);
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

	/** A change that no worker will hear of goes back, and the caller hears why. */
	private send = (marker: MessageFlagPushItem): Promise<void> =>
		this.flagPushService.send(marker).catch(async (error: unknown) => {
			await this.putBack(marker);
			throw error;
		});

	/** The server shows the change. It does not say so of a keyword. */
	settle = async (change: MessageFlagPushItem): Promise<void> => {
		const { messageId, flagName, operation } = change;
		if (isShown(flagName)) {
			await (operation === "add"
				? this.messageFlagService.addFlag(messageId, flagName)
				: this.messageFlagService.removeFlag(messageId, flagName));
		}
		await this.markerService.delete(change);
	};

	/**
	 * Show a mail as the server has it instead of a change it does not get, unless
	 * the person made another change since. The marker goes last, so a worker that
	 * stops in between leaves a change that still waits.
	 *
	 * @returns Whether the app has something to read again
	 */
	putBack = async (change: MessageFlagPushItem): Promise<boolean> => {
		const { accountConfigId, messageId, flagName, operation } = change;
		const latest = await this.markerService.find(messageId, flagName);
		if (latest?.createdAt !== change.createdAt) return false;

		const present = await this.messageFlagService.hasFlag(messageId, flagName);
		const isUndone = isShown(flagName) && present !== (operation === "add");
		if (isUndone) {
			await this.showInList(
				accountConfigId,
				messageId,
				flagName === MessageSystemFlag.Seen
					? { isRead: present }
					: {
							hasStars: present,
							star: present ? StarColor.Yellow : StarColor.None,
						},
			);
		}
		await this.markerService.delete(change);
		return isUndone;
	};
}
