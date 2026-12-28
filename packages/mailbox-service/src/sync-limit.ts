import type {
	AccountAsRead,
	AccountItem,
	IAccountSettingRepository,
	IMailboxRepository,
} from "@remit/data-ports";
import {
	composeSettingName,
	parseAccountSettingValue,
} from "@remit/data-ports/account-settings";
import { AccountSettingName } from "@remit/domain-enums";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Which mail an account reads, when a person chose a number of months. */
export interface SyncLimit {
	/** The oldest day that the account reads. */
	from: number;
	/**
	 * What to ask the mail server for. A day more, because a server counts its days in
	 * a time zone of its own.
	 */
	askSince: Date;
	/** Mail from before this is surely too old. A day more again, for the same reason. */
	tooOldBefore: number;
}

/** The choice of a person, and what follows from it today. */
export interface SyncChoice {
	/** Absent for an account that reads all mail. */
	limit?: SyncLimit;
	/**
	 * When a person last chose. Mail that arrived before this is no new mail any more,
	 * except what came in since the folder was last read.
	 */
	chosenAt?: number;
}

/** The day x months ago, at midnight UTC. The 31st becomes the last day of a shorter month. */
const monthsBefore = (now: number, months: number): number => {
	const today = new Date(now);
	const day = today.getUTCDate();
	const from = new Date(
		Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - months, day),
	);
	if (from.getUTCDate() !== day) from.setUTCDate(0);
	return from.getTime();
};

export const syncLimitFrom = (
	months: number,
	now: number,
): SyncLimit | undefined => {
	if (months === 0) return undefined;
	const from = monthsBefore(now, months);
	return {
		from,
		askSince: new Date(from - DAY_MS),
		tooOldBefore: from - 2 * DAY_MS,
	};
};

/** What says whether mail in a folder is new, or read again after a choice. */
export interface FolderReadAgain {
	createdAt: number;
	/**
	 * Mail that arrived in this folder before this moment isn't new mail when it comes
	 * in now: the folder is read again, for example because a person chose more months
	 * of mail. Remit then only stores it, with its labels. A folder that was made later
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

const readChoice = async (
	accountSetting: Pick<IAccountSettingRepository, "getMany">,
	{ accountConfigId, accountId }: AccountOfChoice,
): Promise<{ months: number; chosenAt?: number }> => {
	const [row] = await accountSetting.getMany(
		[accountConfigId],
		[composeSettingName(AccountSettingName.AccountSyncMonths, accountId)],
	);
	if (!row) return { months: 0 };
	const { value } = parseAccountSettingValue(
		AccountSettingName.AccountSyncMonths,
		row.value,
	);
	return { months: value, chosenAt: row.updatedAt };
};

/**
 * How far back this account reads its mail now. A sync round reads the folder first
 * and this after it: a choice that comes in between then moves the folder on, and the
 * round can't save its position over that.
 */
export const readSyncChoice = async (
	accountSetting: Pick<IAccountSettingRepository, "getMany">,
	account: AccountOfChoice,
): Promise<SyncChoice> => {
	const { months, chosenAt } = await readChoice(accountSetting, account);
	return { limit: syncLimitFrom(months, Date.now()), chosenAt };
};

/**
 * Saves how many months of mail the account reads. For another number than before it
 * then has the folders read again, and for more months each folder starts again at its
 * newest mail. Saving the same number still moves `chosenAt`, and so does leaving
 * `chosen` out, which keeps the number.
 *
 * @returns Whether it is another number than before
 */
export const saveSyncMonths = async (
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
	chosen: number | undefined,
): Promise<boolean> => {
	const { accountConfigId, accountId } = account;
	const before = (await readChoice(accountSetting, account)).months;
	const months = chosen ?? before;
	await accountSetting.upsertOfAccount(account, {
		accountConfigId,
		name: composeSettingName(AccountSettingName.AccountSyncMonths, accountId),
		value: { kind: "Number", value: months },
	});
	if (months === before) return false;
	const isLonger = before !== 0 && (months === 0 || months > before);
	await mailbox.readAgain(accountId, isLonger ? "NewestDown" : "News");
	return true;
};
