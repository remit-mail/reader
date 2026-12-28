import type { AccountItem, MailPlace } from "@remit/data-ports";
import {
	guardConnectionCursor,
	isCursorRebuildNeeded,
	isMessageGoneFromOpenMailbox,
	MailboxCursorPausedError,
	MoveBrokenOffError,
	RefusedForNowError,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import { tellChangeUndone } from "../change-undone.js";
import type { BorrowedConnection } from "../connection-pool.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { MoveMailEvent } from "../events.js";
import { findMailboxRow } from "../mailbox-row.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { emitMoveResync } from "./emit-resync.js";

/**
 * - `Moved`: the server has the mail in the folder that lists it.
 * - `Left`: it is no longer in its folder, and the server didn't say where it is. The
 *   rounds of both folders find it, so its listing stays.
 * - `Waits`: the folder has to be read again first. That round sends the job again.
 * - `NotMoved`: it is still where it was.
 */
type Outcome = "Moved" | "Left" | "Waits" | "NotMoved";

/** Where a mail is and where the person wants it, or nothing when it is there. */
const waitingMove = async (
	{ client }: ProcessContext,
	messageId: string,
): Promise<MailPlace | undefined> => {
	const [place] = await client.message.placesOf([messageId]);
	return place && !place.isHidden && place.listedIn !== place.mailboxId
		? place
		: undefined;
};

/**
 * Brings a mail to the folder that lists it.
 *
 * It asks the row where the mail is and the listing where it has to go, so it doesn't
 * matter how often or in which order these jobs run. A mail that was not moved is
 * listed where the server has it, and the person hears it.
 */
export const handleMoveMail = async (
	event: MoveMailEvent,
	ctx: ProcessContext,
	receiveCount: number,
): Promise<void> => {
	const { accountId, messageId } = event;
	const account = await ctx.client.account.get(accountId);
	if (isAccountDeleted(account, ctx.log)) return;
	const asked = await waitingMove(ctx, messageId);
	if (!asked) return;

	const scoped = async (credentials: Parameters<typeof ctx.pool.borrow>[1]) => {
		const scope = ctx.pool.borrow(account, credentials);
		await moveOn(ctx, account, messageId, scope).finally(() => scope.release());
	};
	const isSignedIn = await withOAuthLifecycle(
		buildLifecycleDeps(ctx.client.secrets, ctx.client.account, ctx.oauth),
		account,
		ctx.log,
		scoped,
	).catch(async (error: unknown) => {
		if (error instanceof RefusedForNowError) {
			await ctx.client.message.keepWaiting([messageId]);
			throw error;
		}
		const isFinal = error instanceof MoveBrokenOffError;
		if (!isFinal && receiveCount < ctx.config.attempts.mailChange) throw error;
		ctx.log.error(
			{ alert: "mail_not_moved", accountId, messageId, error },
			"The mail server did not answer to a move; the mail is listed where it was",
		);
		return false;
	});
	if (isSignedIn) return;
	const place = await waitingMove(ctx, messageId);
	if (place) await listBack(ctx, account, place);
};

const moveOn = async (
	ctx: ProcessContext,
	account: AccountItem,
	messageId: string,
	scope: BorrowedConnection,
): Promise<void> => {
	// Read once the connection is ours: another job may have moved the mail meanwhile.
	await scope.getConnection();
	const place = await waitingMove(ctx, messageId);
	if (!place) return;
	const outcome = await moveOne(ctx, account, place, scope);
	if (outcome === "NotMoved") return listBack(ctx, account, place);
	await emitMoveResync(emitFrom(ctx), {
		accountId: account.accountId,
		sourceMailboxId: place.mailboxId,
		destinationMailboxId: place.listedIn,
	});
};

const moveOne = async (
	{ client }: ProcessContext,
	{ accountId, accountConfigId }: AccountItem,
	place: MailPlace,
	scope: BorrowedConnection,
): Promise<Outcome> => {
	const { messageId, mailboxId, uid, listedIn } = place;
	const source = await findMailboxRow(client.mailbox, accountId, mailboxId);
	const target = await findMailboxRow(client.mailbox, accountId, listedIn);
	if (source.kind === "gone" || target.kind === "gone") return "NotMoved";
	if (isCursorRebuildNeeded(source.mailbox.cursorState)) return "Waits";
	if (uid === 0) return "NotMoved";

	const connection = guardConnectionCursor(
		await scope.getConnection(),
		{ mailboxService: client.mailbox },
		accountId,
		source.mailbox,
	);
	const isSameFolder = await connection
		.openBox(source.mailbox.fullPath, false, true)
		.then(
			() => true,
			(error: unknown) => {
				if (error instanceof MailboxCursorPausedError) return false;
				throw error;
			},
		);
	if (!isSameFolder) return "Waits";

	const { uidMap } = await connection.moveMessages(
		[uid],
		target.mailbox.fullPath,
	);
	const newUid = uidMap.get(uid);
	if (newUid !== undefined) {
		await client.message.saveMoved(messageId, place, {
			mailboxId: listedIn,
			uid: newUid,
		});
		await client.address.reconcileJunkOnlyForMessage(
			messageId,
			await client.mailboxSpecialUse.resolveJunkRolesForConfig(accountConfigId),
		);
		return "Moved";
	}
	await connection.openBox(source.mailbox.fullPath, true, true);
	if (!(await isMessageGoneFromOpenMailbox(connection, uid))) return "NotMoved";
	await client.message.leaveToRounds(place);
	return "Left";
};

const listBack = async (
	ctx: ProcessContext,
	account: AccountItem,
	{ messageId, mailboxId, listedIn }: MailPlace,
): Promise<void> => {
	const { accountId } = account;
	const trash = await ctx.client.mailboxSpecialUse.findTrashMailbox(accountId);
	await ctx.client.message.listBack(
		messageId,
		listedIn,
		trash?.mailboxId === listedIn ? "delete" : "move",
	);
	await tellChangeUndone(ctx.client, account);
	await emitMoveResync(emitFrom(ctx), {
		accountId,
		sourceMailboxId: mailboxId,
		destinationMailboxId: listedIn,
	});
};
