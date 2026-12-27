import { randomUUID } from "node:crypto";
import type {
	FifoQueueProducer,
	IMessageFlagPushRepository,
	MessageFlagPushItem,
	PutMessageFlagPushInput,
} from "@remit/data-ports";

/** Which flag of which mail. The change itself and the place of the mail are read when it is sent. */
export interface FlagPushEvent {
	type: "FLAG_PUSH";
	eventId: string;
	timestamp: number;
	accountId: string;
	accountConfigId: string;
	messageId: string;
	flagName: string;
}

export type FlagPushOperationValue = PutMessageFlagPushInput["operation"];

export interface FlagPushConfig {
	markerService: IMessageFlagPushRepository;
	queue: FifoQueueProducer<FlagPushEvent>;
}

/**
 * Records a change of one flag and has the worker send it. A later change of the
 * same flag takes its place. Call `send` after the app shows the change: a quick
 * worker can already put a refused one back.
 */
export class FlagPushService {
	private markers: IMessageFlagPushRepository;
	private queue: FifoQueueProducer<FlagPushEvent>;

	constructor({ markerService, queue }: FlagPushConfig) {
		this.markers = markerService;
		this.queue = queue;
	}

	record = (change: PutMessageFlagPushInput): Promise<MessageFlagPushItem> =>
		this.markers.put(change);

	send = async ({
		accountId,
		accountConfigId,
		messageId,
		flagName,
	}: MessageFlagPushItem): Promise<void> => {
		const eventId = randomUUID();
		await this.queue.send({
			body: {
				type: "FLAG_PUSH",
				eventId,
				timestamp: Date.now(),
				accountId,
				accountConfigId,
				messageId,
				flagName,
			},
			groupId: accountId,
			deduplicationId: eventId,
		});
	};
}
