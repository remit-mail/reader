import { SETTING_NAME_SEPARATOR } from "@remit/data-ports/account-settings";
import { AccountRemovedError } from "@remit/data-ports/errors";
import { AccountSettingName } from "@remit/domain-enums";
import {
	and,
	eq,
	exists,
	isNotNull,
	isNull,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import type { SqliteStores } from "../databases.js";
import type { RepositoryDb } from "../db.js";
import {
	accountConfigTable,
	accountTable,
} from "../schema/i4-account-config.js";
import { accountSettingTable } from "../schema/i4-account-setting.js";
import { configImportTable } from "../schema/i4-config-import.js";
import { mailboxTable } from "../schema/i4-mailbox.js";
import { holdsRef, isRef, swapRefs } from "./config-import-refs.js";
import { inList } from "./in-list.js";
import { isKeptConfig } from "./still-there.js";

/**
 * Ends a write to the mail database for an account. The mark of a removal is in
 * the app database, so the write can't look at it itself. The mark is there
 * before the clean-up reads the mail: what was written before the mark goes with
 * the clean-up, and what came after it is taken back here. That holds for the
 * removal of the account and of the whole Remit account.
 */
export const takeBackWhenRemoved = async (
	app: RepositoryDb,
	accountId: string,
	takeBack: () => Promise<unknown>,
): Promise<void> => {
	const [account] = await app
		.select({ accountId: accountTable.accountId })
		.from(accountTable)
		.where(
			and(
				eq(accountTable.accountId, accountId),
				isNull(accountTable.deletedAt),
				notExists(
					app
						.select()
						.from(accountConfigTable)
						.where(
							and(
								eq(
									accountConfigTable.accountConfigId,
									accountTable.accountConfigId,
								),
								isNotNull(accountConfigTable.deletedAt),
							),
						),
				),
			),
		);
	if (account) return;
	await takeBack();
	throw new AccountRemovedError(accountId);
};

/** Tells an insert that wrote nothing whether the Remit account was removed. */
export const stopWhenConfigRemoved = async (
	app: RepositoryDb,
	accountConfigId: string,
): Promise<void> => {
	const [kept] = await app
		.select({ accountConfigId: accountConfigTable.accountConfigId })
		.from(accountConfigTable)
		.where(isKeptConfig(accountConfigId));
	if (!kept) throw new AccountRemovedError(accountConfigId);
};

/** The same for a write that belongs to no account but to the whole Remit account. */
export const takeBackWhenConfigRemoved = async (
	app: RepositoryDb,
	accountConfigId: string,
	takeBack: () => Promise<unknown>,
): Promise<void> => {
	const [kept] = await app
		.select({ accountConfigId: accountConfigTable.accountConfigId })
		.from(accountConfigTable)
		.where(isKeptConfig(accountConfigId));
	if (kept) return;
	await takeBack();
	throw new AccountRemovedError(accountConfigId);
};

const FOLDER_SETTINGS: ReadonlySet<string> = new Set([
	AccountSettingName.MailboxDisplayName,
	AccountSettingName.MailboxMuted,
	AccountSettingName.MailboxRole,
]);

/**
 * Delete the settings of folders that no longer exist. They carry only the
 * folder's id, so the mail database is what tells whose folder is left. Gives
 * the number of settings that went, for the log of whoever asked.
 */
export const dropSettingsOfGoneFolders = async (
	{ app, mail }: SqliteStores,
	accountConfigId: string,
): Promise<number> => {
	const settings = await app.db
		.select({
			id: accountSettingTable.accountSettingId,
			name: accountSettingTable.name,
		})
		.from(accountSettingTable)
		.where(eq(accountSettingTable.accountConfigId, accountConfigId));
	const ofFolders = settings.flatMap(({ id, name }) => {
		const [base = "", mailboxId = ""] = name.split(SETTING_NAME_SEPARATOR);
		return FOLDER_SETTINGS.has(base) ? [{ id, mailboxId }] : [];
	});
	const held = await mail.db
		.select({ mailboxId: mailboxTable.mailboxId })
		.from(mailboxTable)
		.where(
			inList(
				mailboxTable.mailboxId,
				ofFolders.map(({ mailboxId }) => mailboxId),
			),
		);
	const heldIds = new Set(held.map(({ mailboxId }) => mailboxId));
	const gone = ofFolders.filter(({ mailboxId }) => !heldIds.has(mailboxId));
	await app.db.delete(accountSettingTable).where(
		inList(
			accountSettingTable.accountSettingId,
			gone.map(({ id }) => id),
		),
	);
	return gone.length;
};

const normalize = (address: string): string => address.trim().toLowerCase();

/**
 * Delete an account's row and everything in the app database that names it: its
 * settings, and in the copy an import keeps of its file its entry and the
 * folders that rules move mail into. The rules themselves stay.
 *
 * An older copy can have an account under the id that the file gave it, so an
 * entry also counts as this account's by its address. It doesn't when its own id
 * is still in use, or when it can be the entry of another account with that
 * address.
 *
 * Another delivery can end the removal at any moment, and the same account can be
 * imported again after that, so every statement asks for the mark of it.
 */
export const deleteAccountRow = async (
	stores: SqliteStores,
	accountId: string,
): Promise<void> => {
	const { app } = stores;
	const [account] = await app.db
		.select()
		.from(accountTable)
		.where(eq(accountTable.accountId, accountId));
	if (!account?.deletedAt) return;
	const { accountConfigId, deletedAt } = account;
	const ofRemoval = and(
		eq(accountTable.accountId, accountId),
		eq(accountTable.deletedAt, deletedAt),
	);
	const isStillRemoved = exists(
		app.db.select().from(accountTable).where(ofRemoval),
	);
	const kept = await app.db
		.select({ accountId: accountTable.accountId, email: accountTable.email })
		.from(accountTable)
		.where(
			and(
				eq(accountTable.accountConfigId, accountConfigId),
				isNull(accountTable.deletedAt),
			),
		);
	const keptIds = kept.map((row) => row.accountId);
	const sameAddressIds = kept
		.filter(({ email }) => normalize(email) === normalize(account.email))
		.map((row) => row.accountId);

	await dropSettingsOfGoneFolders(stores, accountConfigId);

	const { document, createdAt } = configImportTable;
	const entries = sql`json_each(${document}, '$.accounts') as entry`;
	const entryId = sql`entry.value->>'accountId'`;
	// A later import describes the mailbox as it was added again, so only the
	// account's own id counts there.
	const isEntry = sql`(
		${entryId} = ${accountId}
		or (
			lower(trim(entry.value->>'email')) = lower(trim(${account.email}))
			and ${createdAt} < ${deletedAt}
			and ${entryId} not in (select value from json_each(${JSON.stringify(keptIds)}))
			and not exists (
				select 1 from json_each(${JSON.stringify(sameAddressIds)}) as other
				where other.value not in (select ${entryId} from ${entries})
			)
		)
	)`;
	const removedIds = sql`(select ${accountId} union all select ${entryId} from ${entries} where ${isEntry})`;
	const isRefOfAccount = isRef({ accountId });
	const ofConfig = and(
		eq(configImportTable.accountConfigId, accountConfigId),
		isStillRemoved,
	);
	await app.batch([
		app.db
			.delete(accountSettingTable)
			.where(
				and(
					isStillRemoved,
					eq(accountSettingTable.accountConfigId, accountConfigId),
					or(
						sql`instr(${accountSettingTable.name}, ${SETTING_NAME_SEPARATOR + accountId}) > 0`,
						and(
							eq(
								accountSettingTable.name,
								AccountSettingName.DefaultInvitationSenderAccountId,
							),
							sql`${accountSettingTable.value}->>'value' = ${accountId}`,
						),
					),
				),
			),
		app.db
			.update(configImportTable)
			.set({
				document: sql`json_replace(${document},
					'$.accounts', json((
						select json_group_array(json(entry.value))
						from ${entries}
						where not ${isEntry}
					)),
					'$.filters', json((
						select json_group_array(json(iif(
							rule.value->'actionFolder'->>'accountId' in ${removedIds},
							json_set(rule.value, '$.actionFolder', null),
							rule.value
						)))
						from json_each(${document}, '$.filters') as rule
					))
				)`,
			})
			.where(ofConfig),
		app.db
			.update(configImportTable)
			.set(swapRefs(isRefOfAccount, []))
			.where(and(ofConfig, holdsRef(isRefOfAccount))),
		app.db.delete(accountTable).where(ofRemoval),
	]);
};
