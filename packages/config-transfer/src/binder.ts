import { readConfigDocument } from "@remit/config-format/read";
import {
	type AccountAsRead,
	type ConfigImportItem,
	type ConfigImportUnresolvedRefItem,
	type CreateMailboxResult,
	FILTER_NO_ACTION,
	type FilterItem,
	type IAccountSettingRepository,
	type IConfigImportRepository,
	type IFilterRepository,
	type IMailboxRepository,
	isFolderOnServer,
	type MailboxItem,
	type UpdateFilterInput,
} from "@remit/data-ports";
import { composeSettingName } from "@remit/data-ports/account-settings";
import {
	AccountSettingName,
	ConfigImportRefKind,
	ConfigImportState,
	FilterDisabledReason,
	FilterState,
} from "@remit/domain-enums";
import type { AppointFolderRole } from "./import-repositories.js";

export interface ConfigBinderRepositories {
	configImport: Pick<
		IConfigImportRepository,
		"listByAccountConfig" | "replaceRef"
	>;
	accountSetting: Pick<IAccountSettingRepository, "upsertOfAccount">;
	filter: Pick<
		IFilterRepository,
		"listByAccountConfig" | "settleAwaitedFolder" | "update"
	>;
	mailbox: Pick<IMailboxRepository, "listAllByAccount" | "resolveAccountId">;
}

export type CreateImportedFolder = (
	accountId: string,
	folderPath: string,
) => Promise<CreateMailboxResult>;

export interface ConfigBinderDeps {
	repositories: ConfigBinderRepositories;
	appointFolderRole: AppointFolderRole;
	createFolder: CreateImportedFolder;
}

/**
 * What one folder path an import was waiting for is still waiting for, told as
 * a count so a caller can log it without walking the refs again.
 */
export interface BindResult {
	bound: number;
	dropped: number;
	created: number;
	disabled: number;
	stillPending: number;
}

type RefState =
	| { kind: "Waiting"; mailboxId: string }
	| { kind: "Ready"; mailboxId: string }
	| { kind: "Absent" }
	| { kind: "Refused"; reason: FilterItem["disabledReason"] };

/**
 * Bind the folder references an import could not resolve, now that discovery
 * has produced this account's mailboxes.
 *
 * Every reference names a folder by IMAP path, because the ids are new on every
 * discovery. A path discovery did not produce is a folder the account lacks,
 * so the binder creates it through the folder-create mutation and waits for
 * the server to confirm it (imap-mutations R1, R2: wait), binding to that row
 * by id because the server may have normalized its path. Only a created row
 * that is gone means the server refused the folder: that drops the reference
 * and turns its filter off with the reason, unless the filter was already off.
 * A row that failed and that nothing yet shows to be on the server waits for the
 * next discovery, which confirms the folder or removes the row. A folder whose
 * rename or delete the server refused is still there, so it binds.
 *
 * Idempotent and replayable: every write is an upsert or an update onto a row
 * the import already created, and a create is recorded on the reference before
 * the next run, so a second discovery finds nothing to do rather than doing it
 * again differently. A filter or reference that changed since this run read it
 * is left as it is, for the next discovery to read again.
 */
export const bindImportedFolders = async (
	deps: ConfigBinderDeps,
	accountConfigId: string,
	account: AccountAsRead,
): Promise<BindResult> => {
	const { repositories } = deps;
	const { accountId } = account;
	const result: BindResult = {
		bound: 0,
		dropped: 0,
		created: 0,
		disabled: 0,
		stillPending: 0,
	};

	const imports = (
		await repositories.configImport.listByAccountConfig(accountConfigId)
	).filter((row) => row.state === ConfigImportState.Pending);
	if (imports.length === 0) return result;

	const mailboxes = await repositories.mailbox.listAllByAccount(accountId);
	const byPath = new Map(
		mailboxes.map((mailbox) => [mailbox.fullPath, mailbox] as const),
	);
	const byId = new Map(
		mailboxes.map((mailbox) => [mailbox.mailboxId, mailbox] as const),
	);

	const filtersById = new Map(
		(await repositories.filter.listByAccountConfig(accountConfigId)).map(
			(filter) => [filter.filterId, filter] as const,
		),
	);

	const createdByPath = new Map<string, string>();
	const createFolder = async (folderPath: string): Promise<string> => {
		const held = createdByPath.get(folderPath);
		if (held !== undefined) return held;
		const created = await deps.createFolder(accountId, folderPath);
		if (created.outcome === "PathTaken") return FILTER_NO_ACTION;
		createdByPath.set(folderPath, created.mailbox.mailboxId);
		result.created++;
		return created.mailbox.mailboxId;
	};

	// Newest import first, so an older one never speaks over it for a filter.
	const spokenFor = new Set<string>();
	for (const { importId, document: file, unresolvedRefs } of imports) {
		const document = readConfigDocument(file);

		for (const ref of unresolvedRefs) {
			const replaceRef = (next: ConfigImportUnresolvedRefItem | null) =>
				repositories.configImport.replaceRef(importId, ref, next);
			const isFilter = ref.kind === ConfigImportRefKind.FilterAction;
			const filter = isFilter ? filtersById.get(ref.target) : undefined;

			if (isFilter && !filter) {
				await replaceRef(null);
				result.dropped++;
				continue;
			}
			if (filter) {
				if (spokenFor.has(filter.filterId)) continue;
				spokenFor.add(filter.filterId);
			}

			const state = refStateOf(ref, accountId, byPath, byId);
			if (state.kind === "Waiting") {
				if (state.mailboxId !== ref.mailboxId) {
					await replaceRef({ ...ref, mailboxId: state.mailboxId });
				}
				result.stillPending++;
				continue;
			}
			if (state.kind === "Absent") {
				await replaceRef({
					...ref,
					mailboxId: await createFolder(ref.folderPath),
				});
				result.stillPending++;
				continue;
			}

			if (filter) {
				const change = settledFilter(filter, state);
				const settled = await repositories.filter.settleAwaitedFolder(
					filter,
					importId,
					change,
				);
				if (!settled) result.stillPending++;
				else if (change.actionMailboxId !== undefined) result.bound++;
				else result.dropped++;
				if (settled && change.state === FilterState.Disabled) result.disabled++;
				continue;
			}
			if (state.kind === "Refused") {
				await replaceRef(null);
				result.dropped++;
				continue;
			}
			await bindSetting(
				deps,
				accountConfigId,
				account,
				ref,
				state.mailboxId,
				document,
			);
			await replaceRef(null);
			result.bound++;
		}
	}

	return result;
};

export const disableFiltersMissingFolders = async (
	repositories: {
		filter: Pick<IFilterRepository, "listByAccountConfig" | "update">;
		mailbox: Pick<IMailboxRepository, "resolveAccountId">;
	},
	accountConfigId: string,
): Promise<number> => {
	const filters =
		await repositories.filter.listByAccountConfig(accountConfigId);
	let disabled = 0;
	for (const filter of filters) {
		if (filter.state !== FilterState.Active) continue;
		if (filter.actionMailboxId === FILTER_NO_ACTION) continue;
		const owner = await repositories.mailbox.resolveAccountId(
			filter.actionMailboxId,
		);
		if (owner !== null) continue;
		await repositories.filter.update(accountConfigId, filter.filterId, {
			state: FilterState.Disabled,
			disabledReason: FilterDisabledReason.FolderMissing,
		});
		disabled++;
	}
	return disabled;
};

type BoundDocument = ReturnType<typeof readConfigDocument>;

const FOLDERLESS_REASONS: ReadonlySet<FilterItem["disabledReason"]> = new Set([
	FilterDisabledReason.AwaitingFolder,
	FilterDisabledReason.FolderCreateFailed,
]);

/**
 * What a filter becomes once the folder it waited for is there or refused. A
 * folder picked since then stays, and a filter that is off for another reason,
 * or has expired, keeps that.
 */
const settledFilter = (
	filter: FilterItem,
	outcome: Extract<RefState, { kind: "Ready" | "Refused" }>,
): Pick<UpdateFilterInput, "state" | "disabledReason" | "actionMailboxId"> => {
	const awaiting =
		filter.disabledReason === FilterDisabledReason.AwaitingFolder;
	if (filter.actionMailboxId !== FILTER_NO_ACTION) {
		return FOLDERLESS_REASONS.has(filter.disabledReason)
			? { disabledReason: FilterDisabledReason.UserDisabled }
			: {};
	}
	if (outcome.kind === "Refused") {
		return awaiting || filter.state === FilterState.Active
			? { state: FilterState.Disabled, disabledReason: outcome.reason }
			: {};
	}
	return {
		actionMailboxId: outcome.mailboxId,
		...(awaiting
			? { state: FilterState.Active, disabledReason: FilterDisabledReason.None }
			: {}),
	};
};

const findByPath = (
	folderPath: string,
	byPath: ReadonlyMap<string, MailboxItem>,
): MailboxItem | undefined => {
	const exact = byPath.get(folderPath);
	if (exact) return exact;
	const prefix = byPath.get("INBOX")?.namespacePrefix ?? "";
	if (prefix === "" || folderPath.startsWith(prefix)) return undefined;
	return byPath.get(`${prefix}${folderPath}`);
};

const refStateOf = (
	ref: ConfigImportUnresolvedRefItem,
	accountId: string,
	byPath: ReadonlyMap<string, MailboxItem>,
	byId: ReadonlyMap<string, MailboxItem>,
): RefState => {
	if (ref.accountId !== accountId) {
		return { kind: "Waiting", mailboxId: ref.mailboxId };
	}
	const created = byId.get(ref.mailboxId);
	if (created) {
		if (isFolderOnServer(created)) {
			return { kind: "Ready", mailboxId: created.mailboxId };
		}
		return { kind: "Waiting", mailboxId: created.mailboxId };
	}
	const found = findByPath(ref.folderPath, byPath);
	if (found && isFolderOnServer(found)) {
		return { kind: "Ready", mailboxId: found.mailboxId };
	}
	if (found) return { kind: "Waiting", mailboxId: FILTER_NO_ACTION };
	if (ref.mailboxId !== FILTER_NO_ACTION) {
		return {
			kind: "Refused",
			reason: FilterDisabledReason.FolderCreateFailed,
		};
	}
	return { kind: "Absent" };
};

const bindSetting = async (
	deps: ConfigBinderDeps,
	accountConfigId: string,
	account: AccountAsRead,
	ref: ConfigImportUnresolvedRefItem,
	mailboxId: string,
	document: BoundDocument,
): Promise<void> => {
	const { repositories } = deps;
	if (ref.kind === ConfigImportRefKind.FolderRole) {
		await deps.appointFolderRole(
			accountConfigId,
			account,
			ref.target,
			mailboxId,
			ref.folderPath,
		);
		return;
	}

	// The stored document has each account under its id here. An older one keeps
	// the id of the file, also for an account that a merge put on another one, and
	// then the path is the only thing left to match on.
	const named = document.accounts.find(
		(account) => account.accountId === ref.accountId,
	);
	const override = (
		named
			? named.folderOverrides
			: document.accounts.flatMap((a) => a.folderOverrides)
	).find((candidate) => candidate.folderPath === ref.folderPath);
	if (!override) return;

	if (override.displayName !== "") {
		await repositories.accountSetting.upsertOfAccount(account, {
			accountConfigId,
			name: composeSettingName(
				AccountSettingName.MailboxDisplayName,
				mailboxId,
			),
			value: { kind: "String", value: override.displayName },
		});
	}
	if (override.muted !== null) {
		await repositories.accountSetting.upsertOfAccount(account, {
			accountConfigId,
			name: composeSettingName(AccountSettingName.MailboxMuted, mailboxId),
			value: { kind: "MutedFlag", value: override.muted },
		});
	}
};

/**
 * The folder paths an import is still waiting on, for `GET /config`. The newest
 * pending import only: an older one waiting for the same folder is waiting for
 * the same thing, and naming it twice tells nobody anything.
 */
export const pendingImportOf = (
	imports: readonly ConfigImportItem[],
): { importId: string; folderPaths: string[] } | undefined => {
	const pending = imports
		.filter((row) => row.state === ConfigImportState.Pending)
		.sort((a, b) => b.createdAt - a.createdAt)[0];
	if (!pending || pending.unresolvedRefs.length === 0) return undefined;
	return {
		importId: pending.importId,
		folderPaths: [
			...new Set(pending.unresolvedRefs.map((ref) => ref.folderPath)),
		],
	};
};
