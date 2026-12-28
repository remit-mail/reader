import {
	type CalendarReadOptions,
	runCalendarRefresh,
} from "@remit/backend/calendar-refresh";
import type { RemitClient } from "@remit/backend/client";
import { runNeverSpamBackApply } from "@remit/backend/never-spam";
import type { GroupedQueueProducer } from "@remit/data-ports";
import { createLogger } from "@remit/logger";
import { cascadeServicesOf } from "./cascade.js";
import type { DeletionCapabilities } from "./deletion-port.js";
import type {
	AccountDataPurgeEvent,
	AccountDataPurgeFinalizeEvent,
	AccountDeleteEvent,
	AccountDeleteFinalizeEvent,
	AccountExportEvent,
	AccountFinalizeEvent,
	CalendarRefreshEvent,
	OrganizeJobEvent,
	SenderCategoryBackApplyEvent,
	SenderNeverSpamBackApplyEvent,
} from "./events.js";
import {
	finalizeAccountDelete,
	processAccountDelete,
} from "./handlers/account-delete.js";
import { processAccountExport } from "./handlers/account-export.js";
import { processAccountDataPurge } from "./handlers/account-purge.js";
import { processAccountDataPurgeFinalize } from "./handlers/account-purge-finalize.js";
import { processOrganizeJob } from "./handlers/organize-job.js";
import { processSenderCategoryBackApply } from "./handlers/sender-category-backapply.js";

export type { CascadeEntity } from "./cascade.js";
export type { DeletionCapabilities } from "./deletion-port.js";
export type {
	AccountDataPurgeEvent,
	AccountDataPurgeFinalizeEvent,
	AccountDeleteEvent,
	AccountDeleteFinalizeEvent,
	AccountExportEvent,
	AccountFinalizeEvent,
};

export type ClientFanoutEvent =
	| OrganizeJobEvent
	| SenderCategoryBackApplyEvent
	| SenderNeverSpamBackApplyEvent
	| CalendarRefreshEvent;

export interface AccountFanoutContext {
	client: RemitClient<"messageManagement" | "accountFanout">;
	/**
	 * How many subscribed calendars of one person are downloaded before their turn
	 * to be stored, 4 unless the host says otherwise.
	 */
	calendarReadsAtOnce?: number;
	/** The same number as `ApiConfig.calendarFeedMaxBytes`. */
	calendarFeedMaxBytes?: number;
	/** The same as `ApiConfig.calendarFeedFetch`. */
	calendarFeedFetch?: CalendarReadOptions["fetcher"];
}

export type AccountPurgeEvent =
	| AccountDeleteEvent
	| AccountDeleteFinalizeEvent
	| AccountDataPurgeEvent
	| AccountDataPurgeFinalizeEvent;

export interface AccountExportContext {
	client: RemitClient;
	/** The same number as `ImapWorkerConfig.bodyBatchSize`. */
	bodyBatchSize: number;
}

export interface AccountPurgeContext {
	client: RemitClient;
	purgeQueue: GroupedQueueProducer<AccountFinalizeEvent>;
	capabilities: DeletionCapabilities;
}

const log = createLogger();

export const processAccountFanoutEvent = (
	event: ClientFanoutEvent,
	ctx: AccountFanoutContext,
): Promise<void> => {
	switch (event.type) {
		case "OrganizeJob":
			return processOrganizeJob(event, log, { client: ctx.client });
		case "SenderCategoryBackApply":
			return processSenderCategoryBackApply(event, log, { client: ctx.client });
		case "SenderNeverSpamBackApply":
			return runNeverSpamBackApply(ctx.client, event, Date.now()).then(
				(result) => {
					log.info(
						{
							accountConfigId: event.accountConfigId,
							addressId: event.addressId,
							...result,
						},
						"Sender never-spam back-apply delivery finished",
					);
				},
			);
		case "CalendarRefresh":
			return runCalendarRefresh(ctx.client, event, log, {
				readsAtOnce: ctx.calendarReadsAtOnce,
				maxFeedBytes: ctx.calendarFeedMaxBytes,
				fetcher: ctx.calendarFeedFetch,
			});
	}
};

export const processAccountExportEvent = (
	event: AccountExportEvent,
	ctx: AccountExportContext,
): Promise<void> =>
	processAccountExport(event, log, {
		services: cascadeServicesOf(ctx.client),
		storageService: ctx.client.storage,
		bodyQueue: ctx.client.queues.body,
		bodyBatchSize: ctx.bodyBatchSize,
	});

export const processAccountPurgeEvent = (
	event: AccountPurgeEvent,
	ctx: AccountPurgeContext,
): Promise<void> => {
	const services = cascadeServicesOf(ctx.client);
	const enqueueFinalize = (body: AccountFinalizeEvent): Promise<void> =>
		ctx.purgeQueue.send({ body, groupId: body.accountConfigId });
	switch (event.type) {
		case "AccountDelete":
			return processAccountDelete(event, log, {
				services,
				signOut: ctx.capabilities.signOut,
				enqueueFinalize,
			});
		case "FinalizeAccountDelete":
			return finalizeAccountDelete(event, log, {
				services,
				capabilities: ctx.capabilities,
			});
		case "AccountDataPurge":
			return processAccountDataPurge(event, log, {
				services,
				enqueueFinalize,
			});
		case "FinalizeAccountDataPurge":
			return processAccountDataPurgeFinalize(event, log, {
				services,
				capabilities: ctx.capabilities,
			});
	}
};
