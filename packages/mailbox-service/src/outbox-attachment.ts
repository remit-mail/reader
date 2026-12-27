import type { Readable } from "node:stream";
import type {
	IOutboxAttachmentRepository,
	IOutboxMessageRepository,
	OutboxAttachmentItem,
	OutboxMessageItem,
	OutboxMessageMove,
	ReserveOutboxAttachmentResult,
} from "@remit/data-ports";
import { holdsRoom } from "@remit/data-ports";
import {
	ConflictError,
	isNotFoundError,
	withFileAnswer,
} from "@remit/data-ports/errors";
import { base36uuid, deriveCopiedAttachmentId } from "@remit/data-ports/id";
import { OutboxAttachmentRejectionReason } from "@remit/domain-enums";
import type { StorageService } from "@remit/storage-service";
import {
	buildOutboxAttachmentKey,
	UPLOAD_URL_TTL_SECONDS,
} from "@remit/storage-service";
import { inTurn } from "./in-turn.js";
import {
	loadOutboxAttachmentContents,
	type OutboxAttachmentContent,
	outboxAttachmentContentId,
} from "./outbox-attachment-content.js";
import {
	normalizeAttachmentContentType,
	sanitizeAttachmentFilename,
} from "./outbox-attachment-filename.js";
import {
	isOpenForWork,
	type MayHaveArrived,
	refuseIfItMayHaveArrived,
} from "./outbox-status.js";
import { whileBytesMove } from "./while-bytes-move.js";

/**
 * 25 MB is what most receiving servers accept, and base64 inflates it to roughly
 * 34 MB on the wire. The same number caps one file and the sum of a draft's
 * files, so a single file can fill a message.
 */
export const OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES = 25 * 1024 * 1024;

/**
 * A ceiling on how many files one draft can accumulate. The byte cap does not
 * bound the count — a thousand one-byte files stay far under it.
 */
export const OUTBOX_ATTACHMENT_MAX_COUNT = 25;

export type OutboxAttachmentRejectionReasonValue =
	(typeof OutboxAttachmentRejectionReason)[keyof typeof OutboxAttachmentRejectionReason];

export interface OutboxAttachmentReservation {
	outboxAttachmentId: string;
	outboxMessageId: string;
	filename: string;
	contentType: string;
	sizeBytes: number;
	contentId: string;
	uploadUrl: string;
	uploadExpiresAt: number;
}

export type InlineOutboxAttachmentReservation = Omit<
	OutboxAttachmentReservation,
	"uploadUrl"
>;

export interface OutboxAttachmentRejectionDetail {
	reason: OutboxAttachmentRejectionReasonValue;
	message: string;
	limitBytes: number;
	usedBytes: number;
}

type Refused = {
	readonly outcome: "Rejected";
	readonly rejection: OutboxAttachmentRejectionDetail;
};

export type MintOutboxAttachmentOutcome =
	| {
			readonly outcome: "Minted";
			readonly reservation: OutboxAttachmentReservation;
	  }
	| Refused;

export type StoreInlineOutboxAttachmentOutcome =
	| {
			readonly outcome: "Minted";
			readonly reservation: InlineOutboxAttachmentReservation;
	  }
	| Refused;

export type CompleteOutboxAttachmentOutcome =
	| { readonly outcome: "Completed"; readonly attachment: OutboxAttachmentItem }
	| Refused;

export interface MintOutboxAttachmentInput {
	accountConfigId: string;
	outboxMessageId: string;
	mayHaveArrived?: MayHaveArrived;
	filename: string;
	contentType: string;
	sizeBytes: number;
}

export interface StoreInlineOutboxAttachmentInput {
	accountConfigId: string;
	outboxMessageId: string;
	mayHaveArrived?: MayHaveArrived;
	filename: string;
	contentType: string;
	content: Buffer;
}

export interface CopyOutboxAttachmentInput {
	accountConfigId: string;
	outboxMessageId: string;
	mayHaveArrived?: MayHaveArrived;
	/** The mail and the part of it that hold the file. The caller owns that mail. */
	messageId: string;
	partPath: string;
	filename: string;
	contentType: string;
	/** Opens the file. A copy reads it twice: for its size, and for its bytes. */
	open: () => Promise<Readable>;
}

export interface RenewOutboxAttachmentInput {
	accountConfigId: string;
	outboxMessageId: string;
	outboxAttachmentId: string;
}

export interface CompleteOutboxAttachmentInput
	extends RenewOutboxAttachmentInput {
	mayHaveArrived?: MayHaveArrived;
}

export interface OutboxAttachmentConfig {
	outboxMessageService: IOutboxMessageRepository;
	outboxAttachmentService: IOutboxAttachmentRepository;
	storage: StorageService;
	now?: () => number;
}

const formatBytes = (bytes: number): string =>
	`${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/**
 * The copies that run or wait, by person. They go with the repository: a host
 * can have more than one service on it, and a copy that never ended on a
 * repository that is gone must not hold up the next one.
 */
const copyTurnsOf = new WeakMap<
	IOutboxAttachmentRepository,
	Map<string, Promise<unknown>>
>();

export class OutboxAttachmentService {
	private readonly outboxMessageService: IOutboxMessageRepository;
	private readonly attachments: IOutboxAttachmentRepository;
	private readonly storage: StorageService;
	private readonly now: () => number;
	private readonly copyTurns: Map<string, Promise<unknown>>;

	constructor(config: OutboxAttachmentConfig) {
		this.outboxMessageService = config.outboxMessageService;
		this.attachments = config.outboxAttachmentService;
		this.storage = config.storage;
		this.now = config.now ?? (() => Math.floor(Date.now() / 1000));
		this.copyTurns = copyTurnsOf.get(this.attachments) ?? new Map();
		copyTurnsOf.set(this.attachments, this.copyTurns);
	}

	/**
	 * Resolve a draft the caller is entitled to act on.
	 *
	 * Mode "act": the caller has named the draft, so a foreign one is denied with
	 * 403 rather than feigned as a 404. An entry the user can no longer work on
	 * is a conflict. Both abort the request — only the file itself comes back as
	 * a result the composer can render next to the row it refused.
	 *
	 * Same predicate the composer's other two writes use. A `failed` message is
	 * editable and sendable again (#933), and an attachment is part of what the
	 * correction may be — a message refused for the wrong file would otherwise
	 * still be stuck.
	 */
	private getWritableDraft = async (
		accountConfigId: string,
		outboxMessageId: string,
		mayHaveArrived: MayHaveArrived = "Send",
	): Promise<OutboxMessageItem> => {
		const outbox = await this.outboxMessageService.get(
			accountConfigId,
			outboxMessageId,
			"act",
		);

		if (!isOpenForWork(outbox.status)) {
			throw new ConflictError(
				`This message is already ${outbox.status} and can no longer take an attachment. Start a new message to change it.`,
			);
		}
		refuseIfItMayHaveArrived(outbox, mayHaveArrived);

		return outbox;
	};

	private usedBytesOn = async (
		accountConfigId: string,
		outboxMessageId: string,
	): Promise<number> => {
		const held = await this.attachments.listByOutboxMessage(
			accountConfigId,
			outboxMessageId,
		);
		const nowSeconds = this.now();
		return held
			.filter((item) => holdsRoom(item, nowSeconds))
			.reduce((total, item) => total + item.sizeBytes, 0);
	};

	private reject = (
		reason: OutboxAttachmentRejectionReasonValue,
		message: string,
		usedBytes: number,
	): Refused => ({
		outcome: "Rejected",
		rejection: {
			reason,
			message,
			limitBytes: OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES,
			usedBytes,
		},
	});

	private renewReservation = (row: OutboxAttachmentItem) =>
		this.attachments.renew(
			{
				accountConfigId: row.accountConfigId,
				outboxMessageId: row.outboxMessageId,
				outboxAttachmentId: row.outboxAttachmentId,
				reservationExpiresAt: this.now() + UPLOAD_URL_TTL_SECONDS,
			},
			{
				maxTotalBytes: OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES,
				maxCount: OUTBOX_ATTACHMENT_MAX_COUNT,
				nowSeconds: this.now(),
			},
		);

	private reservationRefusal = (
		result:
			| Exclude<ReserveOutboxAttachmentResult, { outcome: "Reserved" }>
			| { outcome: "Missing" },
		filename: string,
		sizeBytes: number,
	): Refused => {
		if (result.outcome === "Missing")
			return this.reject(
				OutboxAttachmentRejectionReason.ReservationExpired,
				"This upload reservation was released because it was abandoned.",
				0,
			);
		if (result.outcome === "OverCountCap")
			return this.reject(
				OutboxAttachmentRejectionReason.TooManyAttachments,
				`This message already carries ${OUTBOX_ATTACHMENT_MAX_COUNT} files, the most one message can hold. Remove one to attach "${filename}".`,
				result.usedBytes,
			);
		return this.reject(
			OutboxAttachmentRejectionReason.MessageTooLarge,
			`"${filename}" is ${formatBytes(sizeBytes)} and this message already carries ${formatBytes(result.usedBytes)}, over the ${formatBytes(OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES)} it can send.`,
			result.usedBytes,
		);
	};

	/**
	 * Room on a draft for one file, and somewhere to put it.
	 *
	 * The row is written before the URL is handed out, and writing it is what
	 * claims the room — the count and the insert are one database transaction, so
	 * two requests arriving together cannot both be told there was space. That is
	 * the whole of the cap; nothing above this layer needs to serialize anything.
	 */
	mint = async (
		input: MintOutboxAttachmentInput,
	): Promise<MintOutboxAttachmentOutcome> => {
		const reserved = await this.reserve(input);
		return "outcome" in reserved ? reserved : this.uploadReservation(reserved);
	};

	storeInline = async (
		input: StoreInlineOutboxAttachmentInput,
	): Promise<StoreInlineOutboxAttachmentOutcome> => {
		const row = await this.reserve({
			...input,
			sizeBytes: input.content.byteLength,
		});
		if ("outcome" in row) return row;
		await this.storage.storeOutboxAttachment({
			accountConfigId: row.accountConfigId,
			accountId: row.accountId,
			outboxMessageId: row.outboxMessageId,
			outboxAttachmentId: row.outboxAttachmentId,
			content: input.content,
		});
		return { outcome: "Minted", reservation: this.reservationOf(row) };
	};

	/**
	 * Puts a file of a received mail on a draft, piece by piece. A copy that is
	 * there is the answer. One that fails leaves the draft without the file.
	 */
	copy = (
		input: CopyOutboxAttachmentInput,
	): Promise<CompleteOutboxAttachmentOutcome> =>
		inTurn(this.copyTurns, input.accountConfigId, () => this.copyNow(input));

	private copyNow = async (
		input: CopyOutboxAttachmentInput,
	): Promise<CompleteOutboxAttachmentOutcome> => {
		const { accountConfigId, outboxMessageId, filename, contentType } = input;
		const { mayHaveArrived } = input;
		await this.getWritableDraft(
			accountConfigId,
			outboxMessageId,
			mayHaveArrived,
		);
		const outboxAttachmentId = deriveCopiedAttachmentId(
			outboxMessageId,
			input.messageId,
			input.partPath,
		);
		const held = await this.attachments.listByOutboxMessage(
			accountConfigId,
			outboxMessageId,
		);
		const attachment = held.find(
			(item) =>
				item.outboxAttachmentId === outboxAttachmentId &&
				item.state === "Stored",
		);
		if (attachment) return { outcome: "Completed", attachment };

		// `reserve` decides. This only saves reading a file it would refuse.
		const nowSeconds = this.now();
		const others = held.filter(
			(item) =>
				item.outboxAttachmentId !== outboxAttachmentId &&
				holdsRoom(item, nowSeconds),
		);
		if (others.length >= OUTBOX_ATTACHMENT_MAX_COUNT) {
			const usedBytes = others.reduce((sum, item) => sum + item.sizeBytes, 0);
			return this.reservationRefusal(
				{ outcome: "OverCountCap", usedBytes },
				filename,
				0,
			);
		}

		// Room is claimed for an exact size, and only the whole file tells it.
		const file = { outboxAttachmentId, filename };
		const sizeBytes = await whileBytesMove(file, async (watched) => {
			let read = 0;
			for await (const piece of watched(await input.open())) {
				read += piece.byteLength;
				if (read > OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES) break;
			}
			return read;
		});
		if (sizeBytes > OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES) {
			return this.reject(
				OutboxAttachmentRejectionReason.FileTooLarge,
				`"${filename}" is over the ${formatBytes(OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES)} a message can carry.`,
				await this.usedBytesOn(accountConfigId, outboxMessageId),
			);
		}
		const row = await this.reserve(
			{
				accountConfigId,
				outboxMessageId,
				mayHaveArrived,
				filename,
				contentType,
				sizeBytes,
			},
			outboxAttachmentId,
		);
		if ("outcome" in row) return row;
		try {
			return await whileBytesMove(file, async (watched) => {
				await this.storage.storeOutboxAttachment({
					accountConfigId,
					accountId: row.accountId,
					outboxMessageId,
					outboxAttachmentId,
					content: { stream: watched(await input.open()), sizeBytes },
				});
				return this.complete({
					accountConfigId,
					outboxMessageId,
					mayHaveArrived,
					outboxAttachmentId,
				});
			});
		} catch (error) {
			await this.attachments.release(accountConfigId, outboxAttachmentId);
			throw error;
		}
	};

	private reserve = async (
		input: MintOutboxAttachmentInput,
		outboxAttachmentId = base36uuid(),
	): Promise<OutboxAttachmentItem | Refused> => {
		const outbox = await this.getWritableDraft(
			input.accountConfigId,
			input.outboxMessageId,
			input.mayHaveArrived,
		);

		const filename = sanitizeAttachmentFilename(input.filename);
		if (filename === null) {
			return this.reject(
				OutboxAttachmentRejectionReason.UnusableFilename,
				"That file's name is empty once path separators and hidden characters are removed. Rename it and try again.",
				await this.usedBytesOn(input.accountConfigId, input.outboxMessageId),
			);
		}
		if (input.sizeBytes <= 0) {
			return this.reject(
				OutboxAttachmentRejectionReason.EmptyFile,
				`"${filename}" is empty, so there is nothing to attach.`,
				await this.usedBytesOn(input.accountConfigId, input.outboxMessageId),
			);
		}
		if (input.sizeBytes > OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES) {
			return this.reject(
				OutboxAttachmentRejectionReason.FileTooLarge,
				`"${filename}" is ${formatBytes(input.sizeBytes)}, over the ${formatBytes(OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES)} a message can carry.`,
				await this.usedBytesOn(input.accountConfigId, input.outboxMessageId),
			);
		}

		const nowSeconds = this.now();
		const reservationExpiresAt = nowSeconds + UPLOAD_URL_TTL_SECONDS;
		const storageKey = buildOutboxAttachmentKey(
			input.accountConfigId,
			outbox.accountId,
			input.outboxMessageId,
			outboxAttachmentId,
		);

		const reserved = await this.attachments.reserve(
			{
				outboxAttachmentId,
				outboxMessageId: input.outboxMessageId,
				accountId: outbox.accountId,
				accountConfigId: input.accountConfigId,
				filename,
				contentType: normalizeAttachmentContentType(input.contentType),
				sizeBytes: input.sizeBytes,
				storageKey,
				reservationExpiresAt,
			},
			{
				maxTotalBytes: OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES,
				maxCount: OUTBOX_ATTACHMENT_MAX_COUNT,
				nowSeconds,
			},
		);

		if (reserved.outcome !== "Reserved")
			return this.reservationRefusal(reserved, filename, input.sizeBytes);

		return reserved.item;
	};

	renew = async (
		input: RenewOutboxAttachmentInput,
	): Promise<MintOutboxAttachmentOutcome> => {
		await this.getWritableDraft(input.accountConfigId, input.outboxMessageId);
		const row = await this.attachments.get(
			input.accountConfigId,
			input.outboxAttachmentId,
		);
		if (
			row.outboxMessageId !== input.outboxMessageId ||
			row.state !== "Pending"
		) {
			throw new ConflictError(
				"Only a pending upload on this draft can be renewed.",
			);
		}
		const renewed = await this.renewReservation(row);
		if (renewed.outcome !== "Reserved")
			return this.reservationRefusal(renewed, row.filename, row.sizeBytes);
		return this.uploadReservation(renewed.item);
	};

	private uploadReservation = async (
		row: OutboxAttachmentItem,
	): Promise<MintOutboxAttachmentOutcome> => {
		const target = await this.storage.createOutboxAttachmentUploadUrl({
			accountConfigId: row.accountConfigId,
			accountId: row.accountId,
			outboxMessageId: row.outboxMessageId,
			outboxAttachmentId: row.outboxAttachmentId,
			sizeBytes: row.sizeBytes,
			expiresAt: row.reservationExpiresAt,
		});
		return {
			outcome: "Minted",
			reservation: { ...this.reservationOf(row), uploadUrl: target.uploadUrl },
		};
	};

	private reservationOf = (
		row: OutboxAttachmentItem,
	): InlineOutboxAttachmentReservation => ({
		outboxAttachmentId: row.outboxAttachmentId,
		outboxMessageId: row.outboxMessageId,
		filename: row.filename,
		contentType: row.contentType,
		sizeBytes: row.sizeBytes,
		contentId: outboxAttachmentContentId(row.outboxAttachmentId),
		uploadExpiresAt: row.reservationExpiresAt,
	});

	/**
	 * Turn an upload into an attachment, on storage's word rather than the
	 * client's.
	 *
	 * On a hosted deployment the bytes went straight to block storage and this is
	 * the first the API hears of them, so the size is read back before the row is
	 * moved to Stored. An object that is absent, or not the size reserved for it,
	 * does not become an attachment — phase 4 sends these bytes, and an
	 * attachment recorded over nothing is a message that cannot be built.
	 */
	complete = async (
		input: CompleteOutboxAttachmentInput,
	): Promise<CompleteOutboxAttachmentOutcome> => {
		const outbox = await this.getWritableDraft(
			input.accountConfigId,
			input.outboxMessageId,
			input.mayHaveArrived,
		);

		const held = await this.attachments.listByOutboxMessage(
			input.accountConfigId,
			input.outboxMessageId,
		);
		const nowSeconds = this.now();
		const usedBytes = held
			.filter((item) => holdsRoom(item, nowSeconds))
			.reduce((total, item) => total + item.sizeBytes, 0);

		const row = held.find(
			(item) => item.outboxAttachmentId === input.outboxAttachmentId,
		);
		if (!row) {
			return this.reject(
				OutboxAttachmentRejectionReason.ReservationExpired,
				"This upload reservation was released because it was abandoned.",
				usedBytes,
			);
		}

		// Completing twice is a retry, not a fault: the second call is told what
		// the first was.
		if (row.state === "Stored") {
			return { outcome: "Completed", attachment: row };
		}

		const stored = await this.storage.statOutboxAttachment(
			input.accountConfigId,
			outbox.accountId,
			input.outboxMessageId,
			input.outboxAttachmentId,
		);
		if (stored === null) {
			return this.reject(
				OutboxAttachmentRejectionReason.UploadMissing,
				"The file never finished uploading. Attach it again.",
				usedBytes,
			);
		}
		if (stored.sizeBytes !== row.sizeBytes) {
			// What landed is not what was announced. Take the row and the bytes,
			// so the room goes back and nothing points at a file that is not there.
			await this.attachments.deleteMany(input.accountConfigId, [
				input.outboxAttachmentId,
			]);
			await this.storage.deleteOutboxAttachment(
				input.accountConfigId,
				outbox.accountId,
				input.outboxMessageId,
				input.outboxAttachmentId,
			);
			return this.reject(
				OutboxAttachmentRejectionReason.SizeMismatch,
				"What arrived is not the file that was announced. Attach it again.",
				Math.max(0, usedBytes - row.sizeBytes),
			);
		}

		const confirmed = await this.attachments.markStored(
			input.accountConfigId,
			input.outboxAttachmentId,
			stored.sizeBytes,
			{
				maxTotalBytes: OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES,
				maxCount: OUTBOX_ATTACHMENT_MAX_COUNT,
				nowSeconds: this.now(),
			},
		);
		if (confirmed === null) {
			// Another completion moved it between the read and the update. Read it
			// back rather than guess.
			const settled = await this.attachments.get(
				input.accountConfigId,
				input.outboxAttachmentId,
			);
			if (settled.state !== "Stored")
				return this.reject(
					OutboxAttachmentRejectionReason.MessageTooLarge,
					"This draft no longer has room to complete this upload. Remove another attachment and retry.",
					await this.usedBytesOn(input.accountConfigId, input.outboxMessageId),
				);
			return { outcome: "Completed", attachment: settled };
		}

		return { outcome: "Completed", attachment: confirmed };
	};

	/**
	 * Whether an attachment is still owed its bytes. The self-hosted upload route
	 * asks before it writes, so a URL minted before a discard cannot put bytes
	 * back under a draft that is gone.
	 */
	hasLiveReservation = async (
		accountConfigId: string,
		outboxAttachmentId: string,
	): Promise<boolean> => {
		const row = await this.attachments
			.get(accountConfigId, outboxAttachmentId)
			.catch((error: unknown) => {
				if (isNotFoundError(error)) return null;
				throw error;
			});
		// Pending only. A Stored row has already been confirmed at a size, and its
		// URL stays signed for the rest of its window — accepting a second write
		// would let the same-length bytes behind a confirmed attachment be
		// replaced.
		return (
			row !== null &&
			row.state === "Pending" &&
			row.reservationExpiresAt >= this.now()
		);
	};

	/**
	 * What a draft holds, as the composer should see it: reservations that have
	 * lapsed are not files, and showing one with no way to tell it apart is worse
	 * than not showing it.
	 */
	listFor = async (
		accountConfigId: string,
		outboxMessageId: string,
	): Promise<OutboxAttachmentItem[]> => {
		const nowSeconds = this.now();
		const held = await this.attachments.listByOutboxMessage(
			accountConfigId,
			outboxMessageId,
		);
		return held.filter((item) => holdsRoom(item, nowSeconds));
	};

	/**
	 * The files a message goes out with, bytes included. The Sent copy is built
	 * from the same rows the wire copy was, so the two carry the same parts.
	 */
	contentsFor = (
		accountConfigId: string,
		accountId: string,
		outboxMessageId: string,
	): Promise<OutboxAttachmentContent[]> =>
		loadOutboxAttachmentContents(
			{ attachments: this.attachments, storage: this.storage },
			{ accountConfigId, accountId, outboxMessageId },
			this.now(),
		);

	/**
	 * The file that stops a send, if any: one still uploading, or one whose
	 * upload never finished. A message must not leave without a file its sender
	 * can see in the composer.
	 */
	unfinishedUpload = async (
		accountConfigId: string,
		outboxMessageId: string,
	): Promise<OutboxAttachmentItem | undefined> => {
		const live = await this.listFor(accountConfigId, outboxMessageId);
		return live.find((item) => item.state !== "Stored");
	};

	/**
	 * Drop the draft's lapsed reservations and answer with the ids that are still
	 * good. The sweep runs this before it decides what to collect: a lapsed row
	 * would otherwise keep vouching for bytes nothing will ever send, and the
	 * object would never be collected while the row that names it survives.
	 *
	 * A stored file whose row is under another draft id is still good: while From
	 * changes, its bytes are at the new id before the row is.
	 */
	reapAndListLive = async (
		accountConfigId: string,
		outboxMessageId: string,
		storedIds: readonly string[] = [],
	): Promise<string[]> => {
		await this.attachments.deleteLapsedReservations(
			accountConfigId,
			outboxMessageId,
			this.now(),
		);
		const held = await this.attachments.listByOutboxMessage(
			accountConfigId,
			outboxMessageId,
		);
		const live = held.map((item) => item.outboxAttachmentId);
		for (const id of storedIds) {
			if (live.includes(id)) continue;
			const elsewhere = await this.attachments
				.get(accountConfigId, id)
				.catch((error: unknown) => {
					if (isNotFoundError(error)) return null;
					throw error;
				});
			if (elsewhere) live.push(id);
		}
		return live;
	};

	/**
	 * Copies the files a draft keeps to where another draft id reads them, and
	 * answers with every file it saw. The originals stay, so a move that does not
	 * go through leaves the draft whole; the sweep collects what is left over
	 * once the draft is gone.
	 */
	copyFor = (
		draft: OutboxMessageItem,
		to: { accountId: string; outboxMessageId: string },
		keepIds?: readonly string[],
	): Promise<OutboxMessageMove["files"]> =>
		inTurn(this.copyTurns, draft.accountConfigId, () =>
			this.copyAllNow(draft, to, keepIds),
		);

	private copyAllNow = async (
		draft: OutboxMessageItem,
		to: { accountId: string; outboxMessageId: string },
		keepIds?: readonly string[],
	): Promise<OutboxMessageMove["files"]> => {
		const { accountConfigId, accountId, outboxMessageId } = draft;
		await this.attachments.deleteLapsedReservations(
			accountConfigId,
			outboxMessageId,
			this.now(),
		);
		const held = await this.attachments.listByOutboxMessage(
			accountConfigId,
			outboxMessageId,
		);
		const isKept = (item: OutboxAttachmentItem) =>
			keepIds?.includes(item.outboxAttachmentId) ?? true;
		const uploading = held.find(
			(item) => isKept(item) && item.state !== "Stored",
		);
		if (uploading) {
			throw withFileAnswer(
				new ConflictError(
					`Attachment ${uploading.outboxAttachmentId} has not finished uploading.`,
				),
				{
					code: "conflict",
					message: `"${uploading.filename}" has not finished uploading. Wait for it, or remove it, and change From again.`,
				},
			);
		}

		const files: { outboxAttachmentId: string; storageKey?: string }[] = [];
		for (const item of held) {
			const { outboxAttachmentId } = item;
			if (!isKept(item)) {
				files.push({ outboxAttachmentId });
				continue;
			}
			const { storageKey } = await whileBytesMove(item, async (watched) => {
				const content = await this.storage.retrieveOutboxAttachmentStream(
					accountConfigId,
					accountId,
					outboxMessageId,
					outboxAttachmentId,
				);
				if (content === null) {
					throw withFileAnswer(
						new ConflictError(
							`Attachment ${outboxAttachmentId} is no longer stored.`,
						),
						{
							code: "conflict",
							message: `"${item.filename}" is no longer stored. Remove it and attach it again.`,
						},
					);
				}
				return this.storage.storeOutboxAttachment({
					accountConfigId,
					...to,
					outboxAttachmentId,
					content: {
						stream: watched(content),
						sizeBytes: item.sizeBytes,
					},
				});
			});
			files.push({ outboxAttachmentId, storageKey });
		}
		return files;
	};

	/**
	 * Keep only the named attachments, deleting the rest with their bytes. This
	 * is how a composer removes a file: the update states what the draft keeps.
	 */
	retainOnly = async (
		accountConfigId: string,
		accountId: string,
		outboxMessageId: string,
		keepIds: readonly string[],
	): Promise<void> => {
		const held = await this.attachments.listByOutboxMessage(
			accountConfigId,
			outboxMessageId,
		);
		const keep = new Set(keepIds);
		const drop = held.filter((item) => !keep.has(item.outboxAttachmentId));

		// Bytes first, rows second — the same order as `discardAll`, and for the
		// same reason: while a row exists its object is accounted for, so a
		// failure part-way leaves something the sweep can still finish. One
		// object that will not delete must not strand the rest, so the failures
		// are collected and raised together once the rows are gone.
		const failures: unknown[] = [];
		for (const item of drop) {
			await this.storage
				.deleteOutboxAttachment(
					accountConfigId,
					accountId,
					outboxMessageId,
					item.outboxAttachmentId,
				)
				.catch((error: unknown) => failures.push(error));
		}

		await this.attachments.deleteMany(
			accountConfigId,
			drop.map((item) => item.outboxAttachmentId),
		);

		if (failures.length > 0) {
			throw new AggregateError(
				failures,
				`Could not delete ${failures.length} of ${drop.length} attachment objects; their rows are gone and the sweep will collect them`,
			);
		}
		for (const item of held) {
			if (keep.has(item.outboxAttachmentId) && item.state === "Pending") {
				const renewed = await this.renewReservation(item);
				if (renewed.outcome !== "Reserved")
					throw withFileAnswer(
						new ConflictError(
							`Attachment ${item.outboxAttachmentId} could not be kept: ${renewed.outcome}`,
						),
						{
							code: "conflict",
							message: this.reservationRefusal(
								renewed,
								item.filename,
								item.sizeBytes,
							).rejection.message,
						},
					);
			}
		}
	};

	/**
	 * Drop every file a draft holds, rows and bytes, as the draft is retired —
	 * a discard, or the APPEND to Sent that removes the row once the message has
	 * left. Rows go last: while they exist the objects are accounted for, and a
	 * failure part-way leaves the sweep able to finish the job.
	 */
	discardAll = async (
		accountConfigId: string,
		accountId: string,
		outboxMessageId: string,
	): Promise<void> => {
		await this.storage.deleteOutboxAttachments(
			accountConfigId,
			accountId,
			outboxMessageId,
		);
		await this.attachments.deleteByOutboxMessage(
			accountConfigId,
			outboxMessageId,
		);
	};
}
