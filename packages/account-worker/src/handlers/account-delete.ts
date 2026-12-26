import type { Logger } from "@remit/logger";
import type { CascadeServices } from "../cascade.js";
import type { DeletionCapabilities } from "../deletion-port.js";
import type {
	AccountDeleteEvent,
	AccountDeleteFinalizeEvent,
} from "../events.js";

/**
 * Whether the account config is there and marked as deleted. The mark is written
 * before the job is queued and goes with the row, last, so a run that was cut off
 * finds it again. The same login can have a row again afterwards, with the same
 * id and without the mark, and that one is not this removal's.
 */
const isBeingDeleted = async (
	accountConfigId: string,
	{ accountConfigService }: CascadeServices,
): Promise<boolean> => {
	const [accountConfig] = await accountConfigService.get([accountConfigId]);
	return accountConfig?.deletedAt !== undefined;
};

export interface AccountDeleteDeps {
	services: CascadeServices;
	signOut: DeletionCapabilities["signOut"];
	enqueueFinalize: (event: AccountDeleteFinalizeEvent) => Promise<void>;
}

export const processAccountDelete = async (
	event: AccountDeleteEvent,
	log: Logger,
	{ services, signOut, enqueueFinalize }: AccountDeleteDeps,
): Promise<void> => {
	const { accountConfigId } = event;
	if (!(await isBeingDeleted(accountConfigId, services))) {
		log.info({ accountConfigId }, "AccountConfig already erased — no-op");
		return;
	}

	await signOut(event.userId, log);
	await enqueueFinalize({ type: "FinalizeAccountDelete", accountConfigId });
	log.info({ accountConfigId }, "Enqueued finalize event");
};

export interface AccountDeleteFinalizeDeps {
	services: CascadeServices;
	capabilities: DeletionCapabilities;
}

/**
 * The AccountConfig row is deleted last: while it exists, a replay finds it
 * and runs the whole erase again. Another delivery can end the erase while this
 * one still runs, so the mark is read again before each step that goes by the
 * account config id alone.
 */
export const finalizeAccountDelete = async (
	event: AccountDeleteFinalizeEvent,
	log: Logger,
	{ services, capabilities }: AccountDeleteFinalizeDeps,
): Promise<void> => {
	const { accountConfigId } = event;
	const steps = [
		() => capabilities.assertReady(log),
		() => capabilities.invalidateContent(accountConfigId, log),
		() => capabilities.eraseAccountConfig(accountConfigId, log),
		() => capabilities.deleteStoragePrefix(`accounts/${accountConfigId}/`, log),
		() => capabilities.deleteStoragePrefix(`exports/${accountConfigId}/`, log),
		() => services.accountConfigService.delete(accountConfigId),
	];
	for (const step of steps) {
		if (!(await isBeingDeleted(accountConfigId, services))) {
			log.info({ accountConfigId }, "Account erase already complete — no-op");
			return;
		}
		await step();
	}
	log.info({ accountConfigId }, "AccountConfig deleted; erase complete");
};
