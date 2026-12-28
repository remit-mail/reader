import type {
	AccountAsRead,
	AccountItem,
	IAccountSettingRepository,
	IMailboxRepository,
} from "@remit/data-ports";
import {
	composeSettingName,
	parseAccountSettingValue,
	SyncFromSchema,
} from "@remit/data-ports/account-settings";
import { AccountSettingName } from "@remit/domain-enums";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Which mail an account reads: the choice of a person. */
export interface SyncChoice {
	/**
	 * The account reads the mail that its server received from this moment on. Absent for
	 * an account that reads all mail. It never moves by itself.
	 */
	from?: number;
	/**
	 * When a person last chose. Mail that arrived before this is no new mail any more,
	 * except what came in since the folder was last read.
	 */
	chosenAt?: number;
}

/**
 * What to ask the mail server for, to surely get all mail from `from` on. A server only
 * compares days, and in a time zone of its own. So this lists some mail from before
 * `from` too, and the arrival time of each mail settles it.
 */
export const listSince = (from: number): Date => new Date(from - DAY_MS);

/** What says whether mail in a folder is new, or read again after a choice. */
export interface FolderReadAgain {
	createdAt: number;
	/**
	 * Mail that arrived in this folder before this moment isn't new mail when it comes
	 * in now: the folder is read again, for example because a person chose an earlier
	 * day. Remit then only stores it, with its labels. A folder that was made later
	 * is read for the first time.
	 */
	readAgainFrom?: number;
	/**
	 * Mail with this UID or a higher one came in since the round before. It is new,
	 * also when a person chose before Remit could read it.
	 */
	newFromUid?: number;
}

export const isReadAgain = (
	{ internalDate, uid }: { internalDate: number; uid: number },
	{ createdAt, readAgainFrom = 0, newFromUid = Infinity }: FolderReadAgain,
): boolean =>
	createdAt < readAgainFrom && internalDate < readAgainFrom && uid < newFromUid;

type AccountOfChoice = Pick<AccountItem, "accountId" | "accountConfigId">;

const readRow = async (
	accountSetting: Pick<IAccountSettingRepository, "getMany">,
	{ accountConfigId, accountId }: AccountOfChoice,
): Promise<{ syncFrom: string; chosenAt?: number }> => {
	const [row] = await accountSetting.getMany(
		[accountConfigId],
		[composeSettingName(AccountSettingName.AccountSyncFrom, accountId)],
	);
	if (!row) return { syncFrom: "" };
	const { value } = parseAccountSettingValue(
		AccountSettingName.AccountSyncFrom,
		row.value,
	);
	return { syncFrom: value, chosenAt: row.updatedAt };
};

const momentOf = (syncFrom: string): number | undefined =>
	syncFrom === "" ? undefined : Date.parse(syncFrom);

/**
 * From when on this account reads its mail. A sync round reads the folder first and this
 * after it: a choice that comes in between then moves the folder on, and the round can't
 * save its position over that.
 */
export const readSyncChoice = async (
	accountSetting: Pick<IAccountSettingRepository, "getMany">,
	account: AccountOfChoice,
): Promise<SyncChoice> => {
	const { syncFrom, chosenAt } = await readRow(accountSetting, account);
	return { from: momentOf(syncFrom), chosenAt };
};

/**
 * Saves from which day on the account reads its mail. For another moment than before it
 * then has the folders read again, and for an earlier one each folder starts again at
 * its newest mail. Saving the same day still moves `chosenAt`, and so does leaving
 * `chosen` out, which keeps the day.
 *
 * @returns Whether it is another moment than before
 */
export const saveSyncFrom = async (
	{
		accountSetting,
		mailbox,
	}: {
		accountSetting: Pick<
			IAccountSettingRepository,
			"getMany" | "upsertOfAccount"
		>;
		mailbox: Pick<IMailboxRepository, "readAgain">;
	},
	account: AccountOfChoice & AccountAsRead,
	chosen: string | undefined,
): Promise<boolean> => {
	const { accountConfigId, accountId } = account;
	const { syncFrom } = await readRow(accountSetting, account);
	const value = SyncFromSchema.parse(chosen ?? syncFrom);
	await accountSetting.upsertOfAccount(account, {
		accountConfigId,
		name: composeSettingName(AccountSettingName.AccountSyncFrom, accountId),
		value: { kind: "String", value },
	});
	const before = momentOf(syncFrom);
	const from = momentOf(value);
	if (from === before) return false;
	const isEarlier =
		before !== undefined && (from === undefined || from < before);
	await mailbox.readAgain(accountId, isEarlier ? "NewestDown" : "News");
	return true;
};
