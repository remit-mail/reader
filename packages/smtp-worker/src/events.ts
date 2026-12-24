export interface BaseEvent {
	accountId: string;
	eventId: string; // Idempotency key
	timestamp: number;
}

export interface SendMessageEvent extends BaseEvent {
	type: "SEND_MESSAGE";
	outboxMessageId: string;
	/** The `updatedAt` of the row this job was ordered on. A job from before the field has none. */
	rowUpdatedAt?: number;
}

export interface ProcessOutboxEvent extends BaseEvent {
	type: "PROCESS_OUTBOX";
	// Processes all queued messages for the account
}

export type SmtpEvent = SendMessageEvent | ProcessOutboxEvent;

export interface AppendSentMessageEvent extends BaseEvent {
	type: "APPEND_SENT_MESSAGE";
	outboxMessageId: string;
	/**
	 * `contentHashOf` the mail as it went out, over `SENT_COPY_HEADERS`, when the
	 * server that took it files a copy in Sent by itself. Then that copy is looked for, and none is stored.
	 */
	filedContentHash?: string;
}
