import type { AccountConfigRemoval } from "@remit/data-ports";
import type { Logger } from "@remit/logger";
import type { CascadeServices } from "../cascade.js";
import type { DeletionCapabilities } from "../deletion-port.js";
import type {
	AccountDeleteEvent,
	AccountDeleteFinalizeEvent,
} from "../events.js";

/**
 * When the account config was marked as deleted, or `undefined` without the row or
 * the mark. The mark is written before the job is queued and goes with the row,
 * last, so a run that was cut off finds it again. The same login can have a row
 * again afterwards, with the same id and without the mark, and that one is not
 * this removal's.
 */
const removalMark = async (
	accountConfigId: string,
	{ accountConfigService }: CascadeServices,
): Promise<number | undefined> => {
	const [accountConfig] = await accountConfigService.get([accountConfigId]);
	return accountConfig?.deletedAt;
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
	if ((await removalMark(accountConfigId, services)) === undefined) {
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
 * account config id alone, and the deletes of the account config and of what is
 * beside it ask for the mark themselves. Another mark is that of a later removal.
 * The steps before it did not see what that one has to erase, so the job starts
 * over.
 */
export const finalizeAccountDelete = async (
	event: AccountDeleteFinalizeEvent,
	log: Logger,
	{ services, capabilities }: AccountDeleteFinalizeDeps,
): Promise<void> => {
	const { accountConfigId } = event;
	const steps: ((removal: AccountConfigRemoval) => Promise<void>)[] = [
		() => capabilities.assertReady(log),
		() => capabilities.invalidateContent(accountConfigId, log),
		(removal) => capabilities.eraseAccountConfig(removal, log),
		() => capabilities.deleteStoragePrefix(`accounts/${accountConfigId}/`, log),
		() => capabilities.deleteStoragePrefix(`exports/${accountConfigId}/`, log),
		(removal) => services.accountConfigService.delete(removal),
	];
	let removal: AccountConfigRemoval | undefined;
	for (const step of steps) {
		const deletedAt = await removalMark(accountConfigId, services);
		if (deletedAt === undefined) {
			log.info({ accountConfigId }, "Account erase already complete — no-op");
			return;
		}
		removal ??= { accountConfigId, deletedAt };
		if (deletedAt !== removal.deletedAt) {
			throw new Error(`Account config ${accountConfigId} is deleted once more`);
		}
		await step(removal);
	}
	log.info({ accountConfigId }, "AccountConfig deleted; erase complete");
};
