import type { IOutboxAttachmentRepository } from "@remit/data-ports";
import { holdsRoom } from "@remit/data-ports";
import type { AttachmentName } from "@remit/data-ports/errors";
import type { StorageService } from "@remit/storage-service";

export interface OutboxAttachmentContent {
	filename: string;
	contentType: string;
	content: Buffer;
	cid: string;
}

export const outboxAttachmentContentId = (outboxAttachmentId: string): string =>
	`${outboxAttachmentId}@remit`;

/**
 * A file on a message that cannot be put into it. Carries the file's name so
 * whoever settles the message can tell the sender which file to fix. A log gets
 * the id: the name is private, so that nothing prints it with the error.
 */
export class OutboxAttachmentUnavailableError extends Error {
	readonly #filename: string;

	constructor(
		{ outboxAttachmentId, filename }: AttachmentName,
		readonly detail: string,
		options?: { cause: unknown },
	) {
		super(
			`Attachment ${outboxAttachmentId} could not be read: ${detail}`,
			options,
		);
		this.name = "OutboxAttachmentUnavailableError";
		this.#filename = filename;
	}

	get filename(): string {
		return this.#filename;
	}

	/** The message as the sender reads it. */
	get answer(): string {
		return `"${this.#filename}" could not be read: ${this.detail}`;
	}
}

const describeCause = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

export interface OutboxAttachmentContentDeps {
	attachments: Pick<IOutboxAttachmentRepository, "listByOutboxMessage">;
	storage: Pick<StorageService, "retrieveOutboxAttachment">;
}

export interface OutboxAttachmentOwner {
	accountConfigId: string;
	accountId: string;
	outboxMessageId: string;
}

/**
 * Every file a message goes out with, bytes included, in the order they were
 * attached. The send op refuses a draft with an upload still open, so a live
 * `Pending` row here, or a `Stored` row with nothing behind it, is a message
 * that cannot be built as the sender saw it — and sending it without the file
 * would be worse than not sending it.
 */
export const loadOutboxAttachmentContents = async (
	deps: OutboxAttachmentContentDeps,
	owner: OutboxAttachmentOwner,
	nowSeconds: number,
): Promise<OutboxAttachmentContent[]> => {
	const held = await deps.attachments.listByOutboxMessage(
		owner.accountConfigId,
		owner.outboxMessageId,
	);
	const live = held
		.filter((item) => holdsRoom(item, nowSeconds))
		.sort((a, b) => a.createdAt - b.createdAt);

	const unfinished = live.find((item) => item.state !== "Stored");
	if (unfinished) {
		throw new OutboxAttachmentUnavailableError(
			unfinished,
			`attachment ${unfinished.outboxAttachmentId} never finished uploading`,
		);
	}

	return Promise.all(
		live.map(async (item) => {
			const content = await Promise.resolve()
				.then(() =>
					deps.storage.retrieveOutboxAttachment(
						owner.accountConfigId,
						owner.accountId,
						owner.outboxMessageId,
						item.outboxAttachmentId,
					),
				)
				.catch((error: unknown) => {
					throw new OutboxAttachmentUnavailableError(
						item,
						`storage failed (${describeCause(error)})`,
						{ cause: error },
					);
				});
			if (content === null) {
				throw new OutboxAttachmentUnavailableError(
					item,
					`nothing is stored at ${item.storageKey}`,
				);
			}
			return {
				filename: item.filename,
				contentType: item.contentType,
				content,
				cid: outboxAttachmentContentId(item.outboxAttachmentId),
			};
		}),
	);
};
