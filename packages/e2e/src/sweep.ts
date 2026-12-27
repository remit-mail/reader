/**
 * Removing a run's scratch mail once the moves of the run are done.
 *
 * A mail is listed in its new folder before the mail server has moved it, and an
 * erase leaves out a mail that is still on its way. So these sweeps wait for the
 * moves first. An erase that waits is one of their own.
 */
import { type ApiClient, waitFor } from "./api.js";

/** The write side's own cap on one delete request's id list. */
const DELETE_PAGE_SIZE = 100;

/**
 * How long a whole sweep may spend waiting. The hook it runs in gets 60s
 * (`playwright.config.ts`) and usually spends most of that on the IMAP wait
 * after it, so this is a slice of that budget rather than another full one.
 */
const DEFAULT_SWEEP_TIMEOUT_MS = 20_000;

/** `waitFor`'s own polling interval — the smallest budget that still buys a
 *  read rather than an immediate timeout. */
const POLL_MS = 1_000;

export interface SweepOptions {
	timeoutMs?: number;
}

const settledMatchIds = async (
	api: ApiClient,
	mailboxId: string,
	query: string,
	timeoutMs: number,
): Promise<string[]> => {
	const settled = await waitFor(
		async () => {
			const matches = await api.searchMatchingMessages(mailboxId, query);
			return {
				ids: matches.map((match) => match.messageId),
				isMoving: matches.some(({ status }) => status === "moving"),
			};
		},
		({ isMoving }) => !isMoving,
		{
			timeoutMs,
			what: `every "${query}" match in ${mailboxId} to reach its folder`,
		},
	);
	return settled.ids;
};

/**
 * Erase every match of `query` in one mailbox once no match is under a move
 * the mail server has not confirmed, paged at the write side's cap. Answers
 * with the ids it removed.
 */
export const deleteSettledMatches = async (
	api: ApiClient,
	mailboxId: string,
	query: string,
	{ timeoutMs = DEFAULT_SWEEP_TIMEOUT_MS }: SweepOptions = {},
): Promise<string[]> => {
	const ids = await settledMatchIds(api, mailboxId, query, timeoutMs);
	for (let i = 0; i < ids.length; i += DELETE_PAGE_SIZE) {
		await api.deleteMessages(ids.slice(i, i + DELETE_PAGE_SIZE), {
			permanent: true,
		});
	}
	return ids;
};

/**
 * The same sweep over every mailbox of one account — what a spec whose move
 * relocated its own fixtures needs, since it no longer knows which folder holds
 * them. The budget is the whole sweep's, not each mailbox's: the account has as
 * many folders as the fixture account happens to hold, and one wait per folder
 * would outlast the hook.
 */
export const deleteSettledMatchesEverywhere = async (
	api: ApiClient,
	accountId: string,
	query: string,
	{ timeoutMs = DEFAULT_SWEEP_TIMEOUT_MS }: SweepOptions = {},
): Promise<string[]> => {
	const deadline = Date.now() + timeoutMs;
	const removed: string[] = [];
	for (const mailbox of await api.listMailboxes(accountId)) {
		removed.push(
			...(await deleteSettledMatches(api, mailbox.mailboxId, query, {
				// Floored at one poll, so a folder reached after the budget is gone
				// is still read once: an empty one costs nothing and a busy one
				// fails naming itself rather than naming an expired budget.
				timeoutMs: Math.max(deadline - Date.now(), POLL_MS),
			})),
		);
	}
	return removed;
};
