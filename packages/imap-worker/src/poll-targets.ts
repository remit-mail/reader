import type { QueuePollerTarget } from "@remit/sqs-client/poller";
import { env } from "expect-env";
import { handler } from "./index.js";

// Mail of the other accounts comes in while the mail server of one is silent. The
// queue gives out the jobs of one account one after the other.
const ACCOUNTS_AT_A_TIME = 4;

// When the worker dies during a job, the later jobs of that account wait this long.
// Longer than its lock on a folder (60 seconds), or the job would find that and skip.
const HOLD_SECONDS = 120;

export const pollTargets: readonly QueuePollerTarget[] = [
	{
		queueUrl: env.SQS_QUEUE_URL_MAILBOXES,
		handler,
		functionName: "imap-worker-mailboxes",
		loops: ACCOUNTS_AT_A_TIME,
		visibilityTimeoutSeconds: HOLD_SECONDS,
	},
	{
		queueUrl: env.SQS_QUEUE_URL_MESSAGES,
		handler,
		functionName: "imap-worker-messages",
		loops: ACCOUNTS_AT_A_TIME,
		visibilityTimeoutSeconds: HOLD_SECONDS,
	},
	// Reads of a calendar, and flag jobs that an earlier version left. Apart from
	// the mail, because the first read of a large calendar at a slow provider can
	// take minutes.
	{
		queueUrl: env.SQS_QUEUE_URL_FLAGS,
		handler,
		functionName: "imap-worker-flags",
	},
	{
		queueUrl: env.SQS_QUEUE_URL_BODY,
		handler,
		functionName: "imap-worker-body",
	},
	{
		queueUrl: env.SQS_QUEUE_URL_MAILBOX_MGMT,
		handler,
		functionName: "imap-worker-mailbox-mgmt",
	},
	{
		queueUrl: env.SQS_QUEUE_URL_MESSAGE_MGMT,
		handler,
		functionName: "imap-worker-message-mgmt",
	},
];
