import type {
	SidebarFolderRow,
	SidebarLabelRow,
} from "@remit/api-openapi-types";
import type {
	AccountItem,
	AccountSettingItem,
	LabelItem,
	MailboxItem,
} from "@remit/data-ports";
import { decodeToken, encodeToken } from "@remit/data-ports/continuation-token";
import { BadRequestError } from "@remit/data-ports/errors";
import { SidebarRowKind } from "@remit/domain-enums";
import { joinLabelFolders } from "@remit/mailbox-service";
import { applyPendingMoveCountPrediction } from "../derive/pendingMoveCounts.js";
import type { RemitClient } from "../service/data-client.js";
import type {
	HandlerContext,
	OperationHandler,
	SidebarOperationIds,
} from "../types.js";
import { groupMailboxOverrides } from "./account-overrides.js";
import { toMailboxResponse, unseenFlagPushes } from "./mailbox.js";
import { searchableMailboxIds } from "./unified-threads.js";

const PAGE_SIZE = 500;

export type SidebarClient = Pick<
	RemitClient<never>,
	| "account"
	| "accountSetting"
	| "flagPush"
	| "label"
	| "labelMailbox"
	| "mailbox"
	| "mailboxSpecialUse"
	| "placementMove"
	| "threadMessage"
>;

type SidebarRow = SidebarLabelRow | SidebarFolderRow;

/** The place of a page's last row: a label, or a folder of an account. */
type SidebarCursor =
	| { labelId: string }
	| { accountId: string; fullPath: string };

const placeOf = (row: SidebarRow): SidebarCursor =>
	"labelId" in row
		? { labelId: row.labelId }
		: { accountId: row.accountId, fullPath: row.fullPath };

const cursorOf = (token: string): SidebarCursor => {
	const { labelId, accountId, fullPath } = decodeToken(token);
	if (typeof labelId === "string") return { labelId };
	if (typeof accountId === "string" && typeof fullPath === "string") {
		return { accountId, fullPath };
	}
	throw new BadRequestError("Invalid continuationToken");
};

const isLive = (account: AccountItem): boolean =>
	account.deletedAt === undefined;

const labelRows = async (
	client: SidebarClient,
	accountConfigId: string,
	labels: readonly LabelItem[],
	accounts: readonly AccountItem[],
	settings: AccountSettingItem[],
): Promise<SidebarLabelRow[]> => {
	if (labels.length === 0) return [];
	// A deleted account's folders are not listed, but its mail counts until it is
	// purged, as it does in the label's own list.
	const accountIds = accounts.map(({ accountId }) => accountId);
	const [mailboxes, trashMailboxIds, mappings] = await Promise.all([
		client.mailbox.listSummariesByAccounts(accountIds),
		client.mailboxSpecialUse.findTrashMailboxIds(accountIds, settings),
		client.labelMailbox.listByLabels(labels.map(({ labelId }) => labelId)),
	]);
	const foldersByLabel = new Map<string, string[]>(
		labels.map(({ labelId }) => [labelId, []]),
	);
	for (const { labelId, mailboxId } of mappings) {
		foldersByLabel.get(labelId)?.push(mailboxId);
	}
	const unread = await client.threadMessage.countUnreadThreadsByLabel(
		accountConfigId,
		[...foldersByLabel].map(([labelId, folderMailboxIds]) => ({
			labelId,
			folderMailboxIds,
		})),
		searchableMailboxIds({ mailboxes, settings, trashMailboxIds }),
	);
	return joinLabelFolders(
		labels,
		accounts.filter(isLive),
		mailboxes,
		mappings,
	).map(({ label, folders }) => ({
		kind: SidebarRowKind.Label,
		labelId: label.labelId,
		accountConfigId: label.accountConfigId,
		name: label.name,
		color: label.color,
		folders,
		createdAt: label.createdAt,
		updatedAt: label.updatedAt,
		unreadCount: unread.get(label.labelId) ?? 0,
	}));
};

/** Every label, with its folder in each account and its unread conversations. */
export const labelsWithUnread = async (
	client: SidebarClient,
	accountConfigId: string,
): Promise<SidebarLabelRow[]> => {
	const [accounts, settings, labels] = await Promise.all([
		client.account.listMailSourcesByAccountConfig(accountConfigId),
		client.accountSetting.listByAccountConfig(accountConfigId),
		client.label.listByAccountConfig(accountConfigId),
	]);
	return labelRows(client, accountConfigId, labels, accounts, settings);
};

const folderRows = async (
	client: SidebarClient,
	mailboxes: readonly MailboxItem[],
	settings: AccountSettingItem[],
): Promise<SidebarFolderRow[]> => {
	if (mailboxes.length === 0) return [];
	const accountIds = [...new Set(mailboxes.map(({ accountId }) => accountId))];
	const [moves, flagPushes] = await Promise.all([
		client.placementMove.listByAccountIds(accountIds),
		client.flagPush.listByAccountIds(accountIds),
	]);
	const overrides = groupMailboxOverrides(settings);
	return applyPendingMoveCountPrediction(
		mailboxes,
		moves,
		unseenFlagPushes(flagPushes),
	).map((mailbox) => ({
		kind: SidebarRowKind.Folder,
		...toMailboxResponse(mailbox, overrides.get(mailbox.mailboxId)),
	}));
};

/**
 * One page of the sidebar: labels by id, then folders by account id and path.
 * The number of statements is the same whatever the page holds, so every read
 * here takes all of its labels, folders or accounts at once.
 *
 * The page asks for one row more than it returns, which tells whether another
 * page follows.
 */
export const sidebarPage = async (
	client: SidebarClient,
	accountConfigId: string,
	continuationToken?: string,
): Promise<{
	items: SidebarRow[];
	continuationToken?: string;
}> => {
	const cursor = continuationToken ? cursorOf(continuationToken) : undefined;
	const afterFolder = cursor && "accountId" in cursor ? cursor : undefined;
	const afterLabel = cursor && "labelId" in cursor ? cursor.labelId : undefined;

	const [accounts, settings, labels] = await Promise.all([
		client.account.listMailSourcesByAccountConfig(accountConfigId),
		client.accountSetting.listByAccountConfig(accountConfigId),
		afterFolder
			? []
			: client.label.listInIdOrder(accountConfigId, {
					after: afterLabel,
					limit: PAGE_SIZE + 1,
				}),
	]);
	const room = PAGE_SIZE + 1 - labels.length;
	const folders =
		room === 0
			? []
			: await client.mailbox.listInPathOrder(
					accounts.filter(isLive).map(({ accountId }) => accountId),
					{ after: afterFolder, limit: room },
				);

	const pageLabels = labels.slice(0, PAGE_SIZE);
	const pageFolders = folders.slice(0, PAGE_SIZE - pageLabels.length);
	const items: SidebarRow[] = [
		...(await labelRows(
			client,
			accountConfigId,
			pageLabels,
			accounts,
			settings,
		)),
		...(await folderRows(client, pageFolders, settings)),
	];
	const last = items.at(-1);
	const more = labels.length + folders.length > PAGE_SIZE;
	return {
		items,
		continuationToken: more && last ? encodeToken(placeOf(last)) : undefined,
	};
};

export const SidebarOperations: Record<
	SidebarOperationIds,
	OperationHandler<SidebarOperationIds>
> = {
	SidebarOperations_listSidebar: async (context, ctx: HandlerContext) => {
		const { continuationToken } = context.request.query as {
			continuationToken?: string;
		};
		return sidebarPage(
			ctx.client,
			ctx.identity.accountConfigId,
			continuationToken,
		);
	},
};
