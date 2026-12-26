import { SETTING_NAME_SEPARATOR } from "@remit/data-ports/account-settings";
import { AccountSettingName } from "@remit/domain-enums";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { SqliteStores } from "../databases.js";
import { accountTable } from "../schema/i4-account-config.js";
import { accountSettingTable } from "../schema/i4-account-setting.js";
import { configImportTable } from "../schema/i4-config-import.js";
import { mailboxTable } from "../schema/i4-mailbox.js";
import { holdsRef, isRef, swapRefs } from "./config-import-refs.js";
import { inList } from "./in-list.js";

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

/**
 * Delete an account's row and everything in the app database that names it: its
 * settings, and its entry in the copy an import keeps of its file. An import may
 * have put its settings on an account that was already here under another id, so
 * an entry also counts as this account's by its address, unless its own id is
 * still in use.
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
	if (!account) return;
	const { accountConfigId } = account;
	const kept = await app.db
		.select({ accountId: accountTable.accountId })
		.from(accountTable)
		.where(
			and(
				eq(accountTable.accountConfigId, accountConfigId),
				isNull(accountTable.deletedAt),
			),
		);
	const keptIds = kept.map((row) => row.accountId);

	await dropSettingsOfGoneFolders(stores, accountConfigId);

	const { document } = configImportTable;
	const isEntry = sql`(
		value->>'accountId' = ${accountId}
		or (
			lower(trim(value->>'email')) = lower(trim(${account.email}))
			and value->>'accountId' not in (select value from json_each(${JSON.stringify(keptIds)}))
		)
	)`;
	const isRefOfAccount = isRef({ accountId });
	const ofConfig = eq(configImportTable.accountConfigId, accountConfigId);
	await app.batch([
		app.db
			.delete(accountSettingTable)
			.where(
				and(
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
				document: sql`json_set(${document}, '$.accounts', json((
					select json_group_array(json(value))
					from json_each(${document}, '$.accounts')
					where not ${isEntry}
				)))`,
			})
			.where(
				and(
					ofConfig,
					// A later import describes the mailbox as it was added again.
					lt(configImportTable.createdAt, account.deletedAt ?? Date.now()),
				),
			),
		app.db
			.update(configImportTable)
			.set(swapRefs(isRefOfAccount, []))
			.where(and(ofConfig, holdsRef(isRefOfAccount))),
		app.db.delete(accountTable).where(eq(accountTable.accountId, accountId)),
	]);
};
