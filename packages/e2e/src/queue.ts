/**
 * The queue the workers read, over the SQS protocol the deployment itself uses.
 *
 * Every other coordinate in this suite is something a user could reach. This
 * one is not, and it is here for the one thing no public surface can express:
 * an at-least-once queue delivering the same event twice. The app cannot be
 * asked to do that — a redelivery is the queue's doing, not the app's — so a
 * spec that wants one puts the event back itself.
 *
 * The sidecar answers the AWS Query protocol over plain form-encoded POSTs and
 * asks for no signature, so this needs no AWS SDK. Its responses are XML from
 * one hand-written serializer (`packages/queue-sidecar/src/protocol.ts`) with a
 * fixed element order, which is what makes reading them with a pattern safe
 * here and would not make it safe against a real endpoint.
 */
import { randomUUID } from "node:crypto";
import { PATHLESS_MUTATION_EVENT_SCHEMA_VERSION } from "@remit/data-ports/mutation-events";
import { type AccountSyncStatus, type ApiClient, waitFor } from "./api.js";
import { queueApi } from "./env.js";

/**
 * Where a sync round, a mail move and a folder create, rename or delete are
 * delivered (`deploy/vps/queues.json`), one FIFO group per account.
 */
export const MAILBOXES_QUEUE = "remit-mailboxes.fifo";

/** Where a record that exhausts its redrive budget on that queue ends up. */
export const MAILBOXES_DLQ = "remit-mailboxes-dlq.fifo";

export const BODY_QUEUE = "remit-body";

/** Where the sync of one folder is delivered, one FIFO group per account. */
export const MESSAGES_QUEUE = "remit-messages.fifo";

const unescapeXml = (value: string): string =>
	value
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");

/**
 * The sidecar resolves a queue by the last segment of `QueueUrl` or by
 * `QueueName` outright, so the suite names queues and leaves the account id in
 * a queue URL — an artefact of the AWS shape — out of its coordinates.
 */
const sqs = async (
	action: string,
	params: Record<string, string>,
): Promise<string> => {
	const response = await fetch(queueApi, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			Action: action,
			Version: "2012-11-05",
			...params,
		}),
	});
	const body = await response.text();
	if (!response.ok) {
		throw new Error(
			`${action} on the queue failed: ${response.status} ${body}`,
		);
	}
	return body;
};

/**
 * The APPEND_SENT_MESSAGE envelope, as the smtp-worker writes it and the
 * imap-worker reads it: `packages/smtp-worker/src/handlers/send-message.ts`
 * and `AppendSentMessageEvent` in `packages/imap-worker/src/events.ts`.
 *
 * Restated rather than imported because this suite depends on nothing in
 * `packages/` — it installs from the public registry alone, and a workspace
 * import would resolve for a monorepo checkout and for nothing else. What keeps
 * the restatement honest is the dispatch on the other side: an envelope the
 * worker cannot recognise throws and holds up the account's line, and at the end
 * of its redrive budget it arrives in {@link MAILBOXES_DLQ}. A silently ignored
 * event is not a shape this can drift into.
 *
 * It goes in the account's own line and not on `remit-message-mgmt`, where the app
 * puts it. That queue has no order and every spec writes to it, so nothing there
 * says when this one event is done. The worker handles an event the same way from
 * either queue.
 */
export const enqueueAppendSentMessage = async (
	accountId: string,
	outboxMessageId: string,
): Promise<void> => {
	const eventId = randomUUID();
	await sqs("SendMessage", {
		QueueName: MAILBOXES_QUEUE,
		MessageGroupId: accountId,
		MessageDeduplicationId: eventId,
		MessageBody: JSON.stringify({
			type: "APPEND_SENT_MESSAGE",
			accountId,
			outboxMessageId,
			eventId,
			timestamp: Date.now(),
		}),
	});
};

export const enqueueBodySync = async (
	accountId: string,
	mailboxId: string,
	messageIds: string[],
): Promise<void> => {
	await sqs("SendMessage", {
		QueueName: BODY_QUEUE,
		MessageBody: JSON.stringify({
			type: "SYNC_MESSAGE_BODY",
			accountId,
			mailboxId,
			messageIds,
			force: true,
			eventId: randomUUID(),
			timestamp: Date.now(),
		}),
	});
};

/**
 * Sync one folder on the connection that serves the sync rounds and the folder
 * deletes, which leaves the folder open there.
 *
 * The self-hosted worker serves every queue over the same connections, so any
 * folder job does this. The source-built lane runs one process per queue, and
 * there only a job on the same queue does.
 *
 * It waits for the folder's own sync time and not for the queue, which holds the
 * jobs of every account. One sync round comes first, so that no earlier round can
 * still move that time. It is asked for once and not with `completeSyncRound`,
 * which asks again when a round is slow: the second round would run before the job
 * below, and it moves the time of an unchanged folder without opening it.
 */
export const leaveFolderOpen = async (
	api: ApiClient,
	accountId: string,
	mailboxId: string,
): Promise<void> => {
	const lastSyncedAt = ({ mailboxes }: AccountSyncStatus): number =>
		mailboxes.find((mailbox) => mailbox.mailboxId === mailboxId)
			?.lastSyncedAt ?? 0;
	const status = () => api.getSyncStatus(accountId);

	const { requestedAt } = await api.triggerSync(accountId);
	const settled = await waitFor(
		status,
		({ syncRequestedAt = 0, syncPhase }) =>
			syncRequestedAt >= requestedAt && syncPhase === "complete",
		{ timeoutMs: 90_000, what: "the sync round before the folder is opened" },
	);
	const eventId = randomUUID();
	await sqs("SendMessage", {
		QueueName: MAILBOXES_QUEUE,
		MessageGroupId: accountId,
		MessageDeduplicationId: eventId,
		MessageBody: JSON.stringify({
			type: "SYNC_MESSAGES",
			accountId,
			mailboxId,
			eventId,
			timestamp: Date.now(),
		}),
	});
	await waitFor(status, (now) => lastSyncedAt(now) > lastSyncedAt(settled), {
		timeoutMs: 90_000,
		what: "the sync that leaves the folder open",
	});
};

/**
 * The MESSAGE_DELETE envelope, as `MessageMoveService.deleteMessages` writes it
 * and `handleMessageDelete` reads it (`packages/imap-worker/src/events.ts`).
 * Restated here for the same reason the append envelope above is, and kept
 * honest the same way: an envelope the worker cannot recognise abandons the
 * delete and shows up as an alert, and one it cannot handle exhausts its budget
 * into `remit-mailboxes-dlq.fifo`.
 *
 * `uid` is the SOURCE folder's uid, which is what the API records at the moment
 * it enqueues — the whole point of a redelivery being dangerous is that the uid
 * no longer names anything once the move has landed.
 */
export interface MessageDeleteEnvelope {
	accountId: string;
	messageId: string;
	mailboxId: string;
	uid: number;
	destinationMailboxId: string;
}

export const enqueueMessageDelete = async (
	envelope: MessageDeleteEnvelope,
): Promise<void> => {
	const eventId = randomUUID();
	await sqs("SendMessage", {
		QueueName: MAILBOXES_QUEUE,
		MessageGroupId: envelope.accountId,
		MessageDeduplicationId: eventId,
		MessageBody: JSON.stringify({
			type: "MESSAGE_DELETE",
			schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
			eventId,
			timestamp: Date.now(),
			operation: "move_to_trash",
			...envelope,
		}),
	});
};

const attributesOf = async (
	queueName: string,
): Promise<Record<string, string>> => {
	const body = await sqs("GetQueueAttributes", {
		QueueName: queueName,
		"AttributeName.1": "All",
	});
	const attributes: Record<string, string> = {};
	for (const [, name, value] of body.matchAll(
		/<Attribute><Name>([^<]*)<\/Name><Value>([^<]*)<\/Value><\/Attribute>/g,
	)) {
		attributes[name] = unescapeXml(value);
	}
	return attributes;
};

export const waitingMessages = async (queueName: string): Promise<number> =>
	Number((await attributesOf(queueName)).ApproximateNumberOfMessages);

/**
 * Wait until a queue holds nothing, delivered or in flight.
 *
 * A record leaves a queue two ways: the consumer deletes it, or the redrive
 * policy moves it to the dead-letter queue. So an empty queue says the event
 * reached a worker and that worker finished with it — which is what makes the
 * assertions after it assertions about a redelivery that happened, rather than
 * about one still sitting on a queue.
 */
export const waitForQueueDrained = async (
	queueName: string,
	{ timeoutMs = 90_000 }: { timeoutMs?: number } = {},
): Promise<void> => {
	await waitFor(
		() => attributesOf(queueName),
		(attributes) =>
			attributes.ApproximateNumberOfMessages === "0" &&
			attributes.ApproximateNumberOfMessagesNotVisible === "0",
		{ timeoutMs, what: `${queueName} to drain` },
	);
};

/**
 * The bodies a queue is holding, read without taking them off it.
 *
 * `VisibilityTimeout=0` is what makes this a look rather than a receive: the
 * records are visible again the moment they are handed over, so reading a
 * dead-letter queue here cannot be what keeps a later reader from seeing what
 * is on it.
 */
export const readVisibleBodies = async (
	queueName: string,
): Promise<string[]> => {
	const body = await sqs("ReceiveMessage", {
		QueueName: queueName,
		MaxNumberOfMessages: "10",
		VisibilityTimeout: "0",
		WaitTimeSeconds: "0",
	});
	return [...body.matchAll(/<Body>([\s\S]*?)<\/Body>/g)].map(([, value]) =>
		unescapeXml(value),
	);
};
