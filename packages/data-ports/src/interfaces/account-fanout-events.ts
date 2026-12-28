import type { ThreadMessageItem } from "../types.js";

export type AccountDeleteEvent = {
	type: "AccountDelete";
	accountConfigId: string;
};

/**
 * Per-account hard-delete. Purges ONE mail account's data (mailboxes,
 * messages, body parts, thread messages, S3 objects) while
 * keeping the AccountConfig/tenant and any sibling accounts intact. Emitted
 * by the API on `deleteAccount`; consumed by the fanout worker.
 */
export type AccountDataPurgeEvent = {
	type: "AccountDataPurge";
	accountId: string;
	accountConfigId: string;
};

export type AccountExportEvent = {
	type: "AccountExport";
	accountConfigId: string;
	accountExportRequestId: string;
};

/**
 * A "all like these" back-apply job (RFC 034, #1278). Rides the same
 * account-fanout queue as export: the API writes a Pending OrganizeJobRequest
 * row and enqueues this; the fanout worker matches one page of the corpus, applies the
 * action, and sends this again for the next page, until the row is Complete/Failed.
 * Never creates a Filter row.
 */
export type OrganizeJobEvent = {
	type: "OrganizeJob";
	accountConfigId: string;
	organizeJobId: string;
	/** Which page: the `nextPosition` of the row. The first page has none. */
	position?: string;
	/** The account whose mail server had to follow the page before. */
	accountId?: string | undefined;
};

/**
 * Retroactive half of a sender-category override (#415, RFC 039 Decision 3).
 * Rides the same account-fanout queue as the organize back-apply: the API
 * enqueues one when `Address.flags.category` is SET, and the fanout worker
 * re-labels a bounded recent batch of that sender's already-classified mail.
 * A CLEAR never enqueues one: reverting to auto-classification says nothing
 * about what the classifier would have answered, and re-deriving it would need
 * every message's body back.
 *
 * `category` and `categorySetAt` together name WHICH set this job was fired
 * for, and the worker refuses a job whose set no longer stands on the Address.
 * That check is what the standard queue's semantics make necessary rather than
 * merely tidy: delivery is at-least-once and unordered, so without it a job
 * that fails and redelivers after the user has corrected the category re-labels
 * those 500 messages back to the superseded one, leaving the flag and the mail
 * permanently disagreeing with nothing to reconcile them.
 */
export type SenderCategoryBackApplyEvent = {
	type: "SenderCategoryBackApply";
	accountConfigId: string;
	addressId: string;
	normalizedEmail: string;
	category: ThreadMessageItem["category"];
	categorySetAt: number;
};

export type SenderNeverSpamBackApplyEvent = {
	type: "SenderNeverSpamBackApply";
	accountConfigId: string;
	addressId: string;
	normalizedEmail: string;
};

/**
 * Somebody looked at their calendar: read the calendars of this person that
 * come from somewhere else again. One event per person and not per calendar,
 * because a host may work this queue one event at a time, and then a feed that
 * hangs would hold up the calendars queued after it.
 *
 * `requestedAt` lets looks that pile up share one read: a calendar read since
 * then is left alone.
 */
export type CalendarRefreshEvent = {
	type: "CalendarRefresh";
	accountConfigId: string;
	requestedAt: number;
};

export type AccountFanoutEvent =
	| AccountDeleteEvent
	| AccountDataPurgeEvent
	| AccountExportEvent
	| OrganizeJobEvent
	| SenderCategoryBackApplyEvent
	| SenderNeverSpamBackApplyEvent
	| CalendarRefreshEvent;
