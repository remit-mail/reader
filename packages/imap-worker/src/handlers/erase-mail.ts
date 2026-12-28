import type { AccountItem, MailboxItem, MailPlace } from "@remit/data-ports";
import { isGoneOnceErasedFrom } from "@remit/data-ports/virtual-copy";
import { MailboxCursorState } from "@remit/domain-enums";
import {
	ExpungeRefusedError,
	guardConnectionCursor,
	type IImapConnection,
	isStoredMailAt,
	MailboxCursorPausedError,
	RefusedForNowError,
	recognisedUids,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import { tellChangeUndone } from "../change-undone.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { EraseMailEvent } from "../events.js";
import { findMailboxRow } from "../mailbox-row.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { emitMailboxResync } from "./emit-resync.js";

const MAILS_PER_ERASE = 500;

/**
 * Erases the mails of a folder that a person confirmed. Those are the hidden ones, so
 * a job that comes twice or late finds none, or others that were confirmed as well.
 *
 * A row goes only when the server had its mail and doesn't have it any more. A mail
 * that was not there is left to the rounds: it can be in another folder. A mail that
 * may not be erased is listed again, and the person hears it.
 */
export const handleEraseMail = async (
	event: EraseMailEvent,
	ctx: ProcessContext,
	receiveCount: number,
): Promise<void> => {
	const { accountId, mailboxId } = event;
	const { client, log } = ctx;
	const account = await client.account.get(accountId);
	if (isAccountDeleted(account, log)) return;
	const folder = await findMailboxRow(client.mailbox, accountId, mailboxId);
	if (folder.kind === "gone") {
		for (const place of await client.message.listHidden(mailboxId)) {
			await client.message.leaveToRounds(place);
		}
		return;
	}

	const isDone = await withOAuthLifecycle(
		buildLifecycleDeps(client.secrets, client.account, ctx.oauth),
		account,
		log,
		async (credentials) => {
			const scope = ctx.pool.borrow(account, credentials);
			await eraseHidden(ctx, account, folder.mailbox, event.uidValidity, () =>
				scope.getConnection(),
			).finally(() => scope.release());
		},
	).catch(async (error: unknown) => {
		if (error instanceof RefusedForNowError) {
			const hidden = await client.message.listHidden(mailboxId);
			await client.message.keepWaiting(hidden.map((place) => place.messageId));
			throw error;
		}
		const isAnswer =
			error instanceof ExpungeRefusedError ||
			error instanceof MailboxCursorPausedError;
		if (!isAnswer && receiveCount < ctx.config.attempts.mailChange) {
			throw error;
		}
		log.error(
			{ alert: "mail_not_erased", accountId, mailboxId, error },
			"Mail was not erased; it is listed again",
		);
		return false;
	});
	if (!isDone) {
		await showAgain(ctx, account, await client.message.listHidden(mailboxId));
	}
	await emitMailboxResync(emitFrom(ctx), { accountId, mailboxId });
};

const eraseHidden = async (
	ctx: ProcessContext,
	account: AccountItem,
	folder: MailboxItem,
	uidValidity: number,
	connect: () => Promise<IImapConnection>,
): Promise<void> => {
	const { message, mailbox } = ctx.client;
	const { accountId } = account;
	const { mailboxId } = folder;
	const connection = guardConnectionCursor(
		await connect(),
		{ mailboxService: mailbox },
		accountId,
		folder,
	);
	const box = await connection.openBox(folder.fullPath, false, true);
	if (box.uidvalidity !== uidValidity) {
		throw new MailboxCursorPausedError("cursor_invalid");
	}
	const leavesForGood = isGoneOnceErasedFrom(
		folder,
		await mailbox.listAllByAccount(accountId),
	);

	const confirmed = await message.listHidden(mailboxId);
	for (let at = 0; at < confirmed.length; at += MAILS_PER_ERASE) {
		const batch = confirmed.slice(at, at + MAILS_PER_ERASE);
		const {
			own: recognised,
			unsure,
			left,
			isRenumbered,
		} = await look(ctx, account, connection, batch);
		if (isRenumbered) {
			await mailbox.update(accountId, mailboxId, {
				cursorState: MailboxCursorState.cursor_invalid,
			});
		}
		await showAgain(ctx, account, unsure);
		// A mail that was listed again during the look is no longer confirmed.
		const hidden = new Set(
			(await message.listHidden(mailboxId)).map(({ messageId }) => messageId),
		);
		const own = recognised.filter(({ messageId }) => hidden.has(messageId));
		const { erased, unmarked } = await connection.deleteMessages(
			own.map(({ uid }) => uid),
		);
		const gone = new Set(leavesForGood ? unmarked : []);
		const removed = own.filter(({ uid }) => erased.includes(uid));
		// Another program took these before we could.
		const taken = own.filter((place) => !removed.includes(place));
		for (const place of [...left, ...taken]) {
			await message.leaveToRounds(place);
		}
		await message.deleteErased(
			mailboxId,
			removed.filter(({ uid }) => gone.has(uid)),
			"Gone",
		);
		await message.deleteErased(
			mailboxId,
			removed.filter(({ uid }) => !gone.has(uid)),
			"MayReturn",
		);
	}
};

/**
 * One look at the mails before they are erased. Of `unsure` nothing proves that the
 * mail at their number is theirs. The number of `left` has no mail.
 */
const look = async (
	{ client, log }: ProcessContext,
	account: AccountItem,
	connection: IImapConnection,
	batch: readonly MailPlace[],
): Promise<{
	own: MailPlace[];
	unsure: MailPlace[];
	left: MailPlace[];
	/** A number of this folder has another mail than Remit stored for it. */
	isRenumbered: boolean;
}> => {
	const present = new Set(
		await connection.search([["UID", batch.map(({ uid }) => uid).join(",")]]),
	);
	const here = batch.filter(({ uid }) => present.has(uid));
	const { recognised } = await recognisedUids(
		client.message,
		account,
		connection,
		here,
	);
	const own: MailPlace[] = [];
	const unsure: MailPlace[] = [];
	let isRenumbered = false;
	for (const place of here) {
		const answer = recognised.has(place.uid)
			? "Yes"
			: await isStoredMailAt(
					{
						messageService: client.message,
						storageService: client.storage,
						log,
					},
					account,
					place.messageId,
					connection,
					place.uid,
				);
		(answer === "Yes" ? own : unsure).push(place);
		if (answer === "No") isRenumbered = true;
	}
	const left = batch.filter((place) => !here.includes(place));
	return { own, unsure, left, isRenumbered };
};

const showAgain = async (
	{ client }: ProcessContext,
	account: AccountItem,
	places: readonly MailPlace[],
): Promise<void> => {
	for (const { messageId, listedIn } of places) {
		await client.message.listBack(messageId, listedIn, "delete");
	}
	if (places.length > 0) await tellChangeUndone(client, account);
};
