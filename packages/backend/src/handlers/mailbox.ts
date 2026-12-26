import type {
	CreateMailboxInput,
	MailboxResponse,
	RenameMailboxInput,
} from "@remit/api-openapi-types";
import type {
	IAccountSettingRepository,
	MailboxItem,
	MessageFlagPushItem,
} from "@remit/data-ports";
import { BadRequestError, ConflictError } from "@remit/data-ports/errors";
import { MessageSystemFlag } from "@remit/domain-enums";
import {
	changeFolderPath,
	createFolder,
	type FolderPathDeps,
	folderInAccount,
	folderInFlight,
	ownedAccount,
	ownedFolder,
} from "@remit/mailbox-service";
import {
	applyPendingMoveCountPrediction,
	type PendingUnseenFlagPush,
} from "../derive/pendingMoveCounts.js";
import type { RemitClient } from "../service/data-client.js";
import { deleteFolder } from "../service/folder-delete.js";
import {
	emptyTrashFor,
	getTrashFor,
} from "../service/message-action-operations.js";
import type { QueueName } from "../service/queues.js";
import { unwrap } from "../service/refusal.js";
import type {
	HandlerContext,
	MailboxDetailOperationIds,
	MailboxOperationIds,
	OperationHandler,
	TrashOperationIds,
} from "../types.js";
import {
	applyMailboxOverrideChanges,
	loadMailboxOverrides,
	loadMailboxOverridesForConfig,
	type MailboxOverrides,
} from "./account-overrides.js";

/**
 * The mute flag and the display-name override are user preferences that live
 * in per-mailbox AccountSetting rows (RFC 032), not on the Mailbox entity.
 * Pick only those keys from a PATCH body: each follows the same `null` → remove,
 * value → set, absent/undefined → no-op semantics as UpdateAddressFlagsInput.
 * The canonical role a folder fills is appointed separately — see
 * FolderRoleOperations.appointFolderRole (RFC 032 exclusive-folder-appointment).
 */
export const pickMailboxOverrideChanges = (
	body: RenameMailboxInput,
): {
	displayNameOverride?: string | null;
	muted?: RenameMailboxInput["muted"];
} => {
	const changes: {
		displayNameOverride?: string | null;
		muted?: RenameMailboxInput["muted"];
	} = {};
	if (Object.hasOwn(body, "displayNameOverride")) {
		changes.displayNameOverride = body.displayNameOverride;
	}
	if (Object.hasOwn(body, "muted")) {
		changes.muted = body.muted;
	}
	return changes;
};

export type MailboxPatchClient = FolderPathDeps & {
	accountSetting: Pick<
		IAccountSettingRepository,
		"get" | "upsertOfAccount" | "delete"
	>;
};

// Overrides land first and independently, so an override-only PATCH never
// touches the folder's mutation state.
export const applyMailboxPatch = async (
	client: MailboxPatchClient,
	accountConfigId: string,
	mailboxId: string,
	accountId: string,
	body: RenameMailboxInput,
): Promise<MailboxItem> => {
	const { fullPath } = body;
	const changes = pickMailboxOverrideChanges(body);
	const account =
		Object.keys(changes).length === 0
			? undefined
			: await client.account.get(accountId);
	const applyOverrides = async (): Promise<void> => {
		if (!account) return;
		await applyMailboxOverrideChanges(
			client.accountSetting,
			accountConfigId,
			account,
			mailboxId,
			changes,
		);
	};

	if (!fullPath) {
		const folder = unwrap(
			await ownedFolder(client, accountConfigId, accountId, mailboxId),
		);
		await applyOverrides();
		return folder;
	}

	const { outcome, mailbox } = unwrap(
		await changeFolderPath(client, accountConfigId, {
			accountId,
			mailboxId,
			fullPath,
		}),
	);
	await applyOverrides();
	if (outcome === "AlreadyRecorded") {
		throw new ConflictError(folderInFlight(mailbox));
	}
	return mailbox;
};

/**
 * Every pending placement move (issue #1271) for an account, on whichever
 * backend is active (`RemitClient.placementMove` is present on both — see
 * `create-remit-client.ts`). Read-only; feeds
 * `applyPendingMoveCountPrediction`'s read-time adjustment only, never mutates
 * stored counts (epic #1281 invariant 4). Markers are written by the
 * imap-worker bulk sync path through `RemitClient.placementMove` on every
 * backend, so this is a real signal on the self-host stack too.
 */
const loadPendingMoves = (client: RemitClient<never>, accountId: string) =>
	client.placementMove.listByAccountId(accountId);

/** The `\Seen` markers: a star (`\Flagged`) says nothing about `unseenCount`. */
export const unseenFlagPushes = (
	pushes: readonly MessageFlagPushItem[],
): PendingUnseenFlagPush[] =>
	pushes
		.filter((push) => push.flagName === MessageSystemFlag.Seen)
		.map((push) => ({ mailboxId: push.mailboxId, operation: push.operation }));

/**
 * Every pending `\Seen` flag-push marker (issue #1273) for an account.
 * `RemitClient.flagPush` is present and WRITTEN on both backends, so this is a
 * real signal on the self-host stack too.
 */
const loadPendingUnseenFlagPushes = async (
	client: RemitClient<never>,
	accountId: string,
): Promise<PendingUnseenFlagPush[]> =>
	unseenFlagPushes(await client.flagPush.listByAccountId(accountId));

export const toMailboxResponse = (
	mailbox: MailboxItem,
	overrides: MailboxOverrides = {},
): MailboxResponse => ({
	mailboxId: mailbox.mailboxId,
	accountId: mailbox.accountId,
	namespaceType: mailbox.namespaceType,
	namespacePrefix: mailbox.namespacePrefix,
	hierarchyDelimiter: mailbox.hierarchyDelimiter,
	fullPath: mailbox.fullPath,
	messageCount: mailbox.messageCount,
	unseenCount: mailbox.unseenCount,
	deletedCount: mailbox.deletedCount,
	specialUse: mailbox.specialUse ? Array.from(mailbox.specialUse) : undefined,
	lastSyncUid: mailbox.lastSyncUid,
	highWaterMarkUid: mailbox.highWaterMarkUid,
	lastMessageSyncAt: mailbox.lastMessageSyncAt,
	syncStatus: mailbox.syncStatus,
	// The row is the only thing that knows what a rename is aiming at, and
	// `fullPath` stays the confirmed one throughout (D2), so without this a
	// client cannot tell a create in flight from a rename in flight, name the
	// target of a failed rename, or offer the right retry.
	pendingPath: mailbox.pendingPath,
	syncFailureReason: mailbox.syncFailureReason,
	statusRefused: mailbox.statusRefused,
	muted: overrides.muted,
	displayNameOverride: overrides.displayNameOverride,
	createdAt: mailbox.createdAt,
	updatedAt: mailbox.updatedAt,
});

export const MailboxOperations = {
	MailboxOperations_listMailboxes: async (context, ctx: HandlerContext) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { accountId } = context.request.params as { accountId: string };
		const { continuationToken } = context.request.query as {
			continuationToken?: string;
		};

		const client = ctx.client;
		const account = await client.account.get(accountId);
		unwrap(ownedAccount(account, accountConfigId, "read"));

		const result = await client.mailbox.listByAccount(accountId, {
			continuationToken,
		});

		// Overrides (mute / display-name / role) live in per-mailbox AccountSetting
		// rows (RFC 032). Load the whole config's set in one query and key it by
		// mailboxId so each mailbox surfaces its overrides without an N+1.
		const overridesByMailbox = await loadMailboxOverridesForConfig(
			client.accountSetting,
			accountConfigId,
		);

		// Read-time prediction for any pending placement move (issue #1271) and
		// pending \Seen flag push (issue #1273) — adjusts messageCount /
		// unseenCount only, never the stored row (epic #1281 invariant 4).
		const pendingMoves = await loadPendingMoves(client, accountId);
		const pendingUnseenFlagPushes = await loadPendingUnseenFlagPushes(
			client,
			accountId,
		);
		// A folder mid-mutation is listed, labelled (D11). Hiding a `deleting` one
		// made a delete that does not settle look like a folder that silently
		// vanished, while the server still held it.
		const items = applyPendingMoveCountPrediction(
			result.items,
			pendingMoves,
			pendingUnseenFlagPushes,
		);

		return {
			items: items.map((mailbox) =>
				toMailboxResponse(
					mailbox,
					overridesByMailbox.get(mailbox.mailboxId) ?? {},
				),
			),
			continuationToken: result.continuationToken,
		};
	},

	MailboxOperations_createMailbox: async (
		context,
		ctx: HandlerContext<"sync">,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { accountId } = context.request.params as { accountId: string };
		const { namespaceType, fullPath } = context.request
			.requestBody as CreateMailboxInput;

		const created = await createFolder(ctx.client, accountConfigId, {
			accountId,
			namespaceType,
			fullPath,
		});
		const { outcome, mailbox } = unwrap(created);
		if (outcome === "Existing") {
			throw new BadRequestError(
				`A folder named “${fullPath}” is already there.`,
			);
		}
		return toMailboxResponse(mailbox);
	},
} satisfies Record<
	MailboxOperationIds,
	OperationHandler<MailboxOperationIds, QueueName>
>;

export const MailboxDetailOperations = {
	MailboxDetailOperations_getMailbox: async (context, ctx: HandlerContext) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { accountId, mailboxId } = context.request.params as {
			accountId: string;
			mailboxId: string;
		};

		const client = ctx.client;
		const account = await client.account.get(accountId);
		unwrap(ownedAccount(account, accountConfigId, "read"));

		const mailbox = await client.mailbox.get(accountId, mailboxId);
		unwrap(folderInAccount(mailbox, accountId, "read"));
		const overrides = await loadMailboxOverrides(
			client.accountSetting,
			accountConfigId,
			mailboxId,
		);

		// Read-time prediction for any pending placement move (issue #1271) and
		// pending \Seen flag push (issue #1273) — adjusts messageCount /
		// unseenCount only, never the stored row (epic #1281 invariant 4).
		const pendingMoves = await loadPendingMoves(client, accountId);
		const pendingUnseenFlagPushes = await loadPendingUnseenFlagPushes(
			client,
			accountId,
		);
		const adjusted =
			applyPendingMoveCountPrediction(
				[mailbox],
				pendingMoves,
				pendingUnseenFlagPushes,
			)[0] ?? mailbox;

		return toMailboxResponse(adjusted, overrides);
	},

	MailboxDetailOperations_renameMailbox: async (
		context,
		ctx: HandlerContext<"sync">,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { accountId, mailboxId } = context.request.params as {
			accountId: string;
			mailboxId: string;
		};
		const body = context.request.requestBody as RenameMailboxInput;

		const client = ctx.client;
		const mailbox = await applyMailboxPatch(
			client,
			accountConfigId,
			mailboxId,
			accountId,
			body,
		);
		const overrides = await loadMailboxOverrides(
			client.accountSetting,
			accountConfigId,
			mailboxId,
		);
		return toMailboxResponse(mailbox, overrides);
	},

	MailboxDetailOperations_deleteMailbox: async (
		context,
		ctx: HandlerContext<"sync">,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { accountId, mailboxId } = context.request.params as {
			accountId: string;
			mailboxId: string;
		};
		const { permanent, confirmation } = context.request.query as {
			permanent?: boolean;
			confirmation?: number;
		};
		if (!permanent && confirmation) {
			throw new BadRequestError(
				"Without `permanent` only an empty folder is deleted, so `confirmation` has to be 0. Nothing was deleted.",
			);
		}

		unwrap(
			await deleteFolder(ctx.client, accountConfigId, {
				accountId,
				mailboxId,
				requireEmpty: !permanent,
				moveMailTo: null,
				confirmedCount: permanent ? confirmation : undefined,
			}),
		);
		return { statusCode: 204 };
	},
} satisfies Record<
	MailboxDetailOperationIds,
	OperationHandler<MailboxDetailOperationIds, QueueName>
>;

export const TrashOperations = {
	TrashOperations_getTrash: async (context, ctx: HandlerContext<"sync">) => {
		const { accountId } = context.request.params as { accountId: string };

		return getTrashFor(ctx.client, ctx.identity.accountConfigId, accountId);
	},

	TrashOperations_emptyTrash: async (context, ctx: HandlerContext<"sync">) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { accountId } = context.request.params as { accountId: string };

		const { confirmation } = context.request.query as {
			confirmation?: string;
		};

		return emptyTrashFor(ctx.client, accountConfigId, accountId, confirmation);
	},
} satisfies Record<
	TrashOperationIds,
	OperationHandler<TrashOperationIds, QueueName>
>;
