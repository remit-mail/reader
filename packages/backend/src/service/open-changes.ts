import type {
	AccountOpenChange,
	AccountOpenChangesResponse,
} from "@remit/api-openapi-types";
import { describeChange } from "@remit/calendar-service";
import type { AccountItem, CalendarChangeItem } from "@remit/data-ports";
import {
	CalendarOvertakenError,
	ConflictError,
} from "@remit/data-ports/errors";
import { confirmationOf, ownedAccount } from "@remit/mailbox-service";
import { toChangeResponse } from "../handlers/calendar-event.js";
import type { RemitClient } from "./data-client.js";
import { unwrap } from "./refusal.js";

/** One account, or without `accountId` all of a person. */
type Accounts = Pick<AccountItem, "accountConfigId"> &
	Partial<Pick<AccountItem, "accountId">>;

/** The open changes of these accounts, and what stands for exactly those. */
const openChangesOf = async (
	{ calendarStore }: RemitClient<never>,
	{ accountConfigId, accountId }: Accounts,
): Promise<{ changes: CalendarChangeItem[]; confirmation: string }> => {
	const changes = await calendarStore.repos.calendarChange.list(
		accountConfigId,
		accountId,
	);
	return {
		changes,
		confirmation: confirmationOf(changes.map(({ changeId }) => changeId)),
	};
};

const describeOpenChanges = async (
	client: RemitClient<never>,
	accounts: Accounts,
): Promise<AccountOpenChangesResponse> => {
	const { changes, confirmation } = await openChangesOf(client, accounts);
	if (changes.length === 0) return { items: [], confirmation };
	const calendars = await client.calendarCollection.listByAccountConfig(
		accounts.accountConfigId,
	);
	const zones = new Map(
		calendars.map(({ calendarId, timezone }) => [calendarId, timezone]),
	);
	const items: AccountOpenChange[] = [];
	for (const change of changes) {
		const timezone = zones.get(change.calendarId) ?? "";
		items.push({
			calendarObjectId: change.calendarObjectId,
			calendarId: change.calendarId,
			...(await describeChange(change, timezone)),
			change: toChangeResponse(change),
		});
	}
	return { items, confirmation };
};

/** The calendar changes that go for good with an account, or with its sign-in. */
export const listOpenChangesFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
	accountId: string,
): Promise<AccountOpenChangesResponse> => {
	const account = await client.account.get(accountId);
	unwrap(ownedAccount(account, accountConfigId, "read"));
	return describeOpenChanges(client, account);
};

/** The calendar changes of all accounts of a person, which go when they delete themselves. */
export const listAllOpenChangesFor = (
	client: RemitClient<never>,
	accountConfigId: string,
): Promise<AccountOpenChangesResponse> =>
	describeOpenChanges(client, { accountConfigId });

const openChangesRefusal = (): ConflictError => {
	const refusal = new ConflictError(
		"Nothing was removed, because there are calendar changes that may not have reached the provider. Look at them first, and then remove it again.",
	);
	refusal.publicApiError = { code: "open_changes" };
	return refusal;
};

/**
 * Removes something that takes the open changes of these accounts with it, when
 * the person saw exactly those. `remove` gets their ids, so that its commit can
 * refuse one that was made since.
 */
export const removingSeenChanges = async (
	client: RemitClient<never>,
	accounts: Accounts,
	confirmed: string | undefined,
	remove: (changeIds: string[]) => Promise<unknown>,
): Promise<void> => {
	const { changes, confirmation } = await openChangesOf(client, accounts);
	if (changes.length > 0 && confirmed !== confirmation) {
		throw openChangesRefusal();
	}
	await remove(changes.map(({ changeId }) => changeId)).catch(
		(error: unknown) => {
			throw error instanceof CalendarOvertakenError
				? openChangesRefusal()
				: error;
		},
	);
};
