import {
	buildScheduledSyncDedupId,
	type SyncMailboxesEvent,
	triggerAccountSync,
} from "@remit/backend/trigger-sync";
import type {
	AccountItem,
	FifoQueueProducer,
	IAccountRepository,
	IMailboxRepository,
} from "@remit/data-ports";
import type { Logger } from "@remit/logger";
import { hasStoredCredential } from "@remit/mailbox-service/account-credentials";
import pMap from "p-map";
import {
	isAccountDeleted,
	isAccountReauthRequired,
	isMailSyncDisabled,
	isUnsyncableHost,
} from "../account-check.js";
import { isStale } from "../freshness.js";
import { foldersToEmpty } from "../handlers/mail-off.js";
import {
	SCHEDULER_ENQUEUE_CONCURRENCY,
	SCHEDULER_PAGE_SIZE,
} from "./config.js";

export interface RunSchedulerTickDeps {
	accountService: Pick<IAccountRepository, "listAllAccountsPage">;
	queue: FifoQueueProducer<SyncMailboxesEvent>;
	log: Logger;
	offlineIntervalMs: number;
	/**
	 * How often this tick itself runs — the dedup-id bucket width for
	 * `buildScheduledSyncDedupId`, so consecutive ticks each get a fresh id.
	 */
	tickIntervalMs: number;
	/** Injectable for tests; defaults to `Date.now()`. */
	now?: number;
	/**
	 * Collect attachment bytes the database does not know about, for one account.
	 *
	 * The tick already walks every account on a cadence, which is the only thing
	 * this needs. It exists because an upload URL minted for a draft stays valid
	 * after that draft is discarded, and where the browser writes straight to
	 * block storage nothing is in the path to refuse it — see
	 * `sweepAbandonedOutboxAttachments`. Optional only so a test can leave it out;
	 * both real entry points pass it.
	 */
	sweepAttachments?: (account: AccountItem) => Promise<void>;
	/** Resolves with the number of mails that are listed again as not deleted. */
	endLostChanges: (account: AccountItem, now: number) => Promise<number>;
	mailboxService: Pick<IMailboxRepository, "listNeverReadWithMail">;
}

export interface SchedulerTickResult {
	scanned: number;
	enqueued: number;
	skipped: number;
	/** The accounts with mail off that still have to let go of mail. */
	emptying: number;
	swept: number;
	sweepFailed: number;
	notErased: number;
	lostChangesFailed: number;
}

/**
 * `isAccountDeleted` / `isUnsyncableHost` / `isAccountReauthRequired` each log
 * one line per ineligible account — the right volume for their real call site
 * (once per SYNC_MAILBOXES event). Run across the whole account base every
 * tick, that becomes one log line per deleted/reauth/placeholder account
 * every 5 minutes, forever (review #1250). The tick already reports the
 * aggregate `skipped` count, so eligibility checks here go through a silent
 * logger — the per-event path (sync-mailboxes.ts) is untouched and keeps
 * logging normally.
 */
const silentLogger: Logger = (() => {
	const noop = () => {};
	const stub = {
		info: noop,
		warn: noop,
		error: noop,
		debug: noop,
		fatal: noop,
		trace: noop,
		child: () => stub,
	};
	return stub as unknown as Logger;
})();

const isEligible = (account: AccountItem): boolean => {
	if (isAccountDeleted(account, silentLogger)) return false;
	if (isMailSyncDisabled(account, silentLogger)) return false;
	if (isUnsyncableHost(account, silentLogger)) return false;
	if (isAccountReauthRequired(account, silentLogger)) return false;
	// An account storing no credential can only produce a sync that fails at
	// credential resolution (issue #1120); the tick would enqueue one every
	// tick, forever, for an account the user never finished setting up.
	if (!hasStoredCredential(account)) return false;
	return true;
};

const isOff = (account: AccountItem): boolean =>
	!isAccountDeleted(account, silentLogger) &&
	isMailSyncDisabled(account, silentLogger) &&
	!isUnsyncableHost(account, silentLogger);

/**
 * One tick of the periodic mailbox-sync scheduler (#1247, restructured
 * #1251). Pages through every account (never loading the whole account base
 * into memory), decides per account via `isStale` against the single
 * offline threshold, and enqueues SYNC_MAILBOXES for the accounts that are
 * due — in bounded-concurrency batches, never an unbounded `Promise.all`.
 *
 * Every enqueue goes through the same `triggerAccountSync` the manual
 * POST /sync path uses, with a scheduler-specific, time-bucketed dedup id
 * (`buildScheduledSyncDedupId`, bucketed by `tickIntervalMs`) so this tick
 * can never collide with its own previous tick or with a concurrent manual
 * trigger (see trigger-sync.ts). Concurrent-sync safety for the mailbox
 * itself is MailboxLockService's job, inside the worker handler — this tick
 * only decides "is a sync due" and enqueues; it never talks to IMAP.
 */
export const runSchedulerTick = async (
	deps: RunSchedulerTickDeps,
): Promise<SchedulerTickResult> => {
	const { accountService, queue, log, offlineIntervalMs, tickIntervalMs } =
		deps;
	const now = deps.now ?? Date.now();

	const enqueue = ({ accountId }: AccountItem) =>
		triggerAccountSync({
			queue,
			accountId,
			dedupId: buildScheduledSyncDedupId(accountId, now, tickIntervalMs),
		});

	let cursor: string | undefined;
	let scanned = 0;
	let enqueued = 0;
	let skipped = 0;
	let emptying = 0;
	let swept = 0;
	let sweepFailed = 0;
	let notErased = 0;
	let lostChangesFailed = 0;

	const goOnEmptying = async (account: AccountItem): Promise<number> => {
		const left = await foldersToEmpty(deps.mailboxService, account);
		if (left.length === 0) return 0;
		const count = await deps.endLostChanges(account, now);
		await enqueue(account);
		emptying += 1;
		return count;
	};

	do {
		const page = await accountService.listAllAccountsPage({
			limit: SCHEDULER_PAGE_SIZE,
			cursor,
		});
		scanned += page.items.length;

		const due = page.items.filter(
			(account) =>
				isEligible(account) &&
				isStale(account.lastSyncAt, now, offlineIntervalMs),
		);
		skipped += page.items.length - due.length;

		await pMap(due, enqueue, { concurrency: SCHEDULER_ENQUEUE_CONCURRENCY });
		enqueued += due.length;

		if (deps.sweepAttachments) {
			// After the enqueue, never before it. Enqueuing mail is the tick's job
			// and collecting bytes is housekeeping; on a hosted Lambda a slow sweep
			// ahead of the enqueue eats the invocation budget, and a timeout is not
			// catchable, so the remaining pages would never be enqueued at all.
			//
			// Every account, not only the ones due a sync: abandoned bytes have
			// nothing to do with how recently mail was fetched. Bounded to the same
			// concurrency as the enqueues.
			//
			// Contained, because this is housekeeping and enqueuing mail is not. An
			// unreadable input or a storage permission error thrown from here would
			// otherwise reach the loop, which logs and exits, and compose would
			// restart the process every five seconds — no account would ever be
			// enqueued again. A failed sweep costs a tick's collection and nothing
			// else; the count is what makes that visible.
			const sweep = deps.sweepAttachments;
			const outcomes = await pMap(
				page.items,
				(account) =>
					sweep(account).then(
						() => true,
						(error: unknown) => {
							log.error(
								{ accountId: account.accountId, error },
								"Outbox attachment sweep failed for account",
							);
							return false;
						},
					),
				{ concurrency: SCHEDULER_ENQUEUE_CONCURRENCY },
			);
			swept += outcomes.filter(Boolean).length;
			sweepFailed += outcomes.filter((ok) => !ok).length;
		}

		// Contained like the sweep, and for the same reason: a failure costs one
		// account this tick, never the scheduler. Only for an account that can be
		// connected to, since a move that is sent again needs that.
		//
		// An account with mail off comes back here until its mail is gone, so a lost
		// job or a change that still waited keeps none of it.
		const checks = await pMap(
			page.items.filter((account) => isEligible(account) || isOff(account)),
			(account) =>
				(isOff(account)
					? goOnEmptying(account)
					: deps.endLostChanges(account, now)
				).then(
					(count) => count,
					(error: unknown) => {
						log.error(
							{ accountId: account.accountId, error },
							"Looking for lost moves and erases failed for account",
						);
						return null;
					},
				),
			{ concurrency: SCHEDULER_ENQUEUE_CONCURRENCY },
		);
		for (const count of checks) {
			if (count === null) lostChangesFailed += 1;
			else notErased += count;
		}

		cursor = page.cursor ?? undefined;
	} while (cursor);

	log.info(
		{
			scanned,
			enqueued,
			skipped,
			emptying,
			swept,
			sweepFailed,
			notErased,
			lostChangesFailed,
		},
		"Scheduled-sync tick complete",
	);

	return {
		scanned,
		enqueued,
		skipped,
		emptying,
		swept,
		sweepFailed,
		notErased,
		lostChangesFailed,
	};
};
