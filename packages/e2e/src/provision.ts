/**
 * Stand up a throwaway user with one IMAP account, isolated from the shared
 * onboarded run.
 *
 * A spec that deletes a folder which has held mail leaves stale message events
 * behind — they reference a mailbox that no longer exists — and those park the
 * account's message queue. That is contained to the account it happened on, so a
 * folder-churning spec runs against its own user here. A separate user, not just
 * a second account on the shared user: the API has no per-account delete, so a
 * second account would linger in the shared user's account list and change every
 * per-account screen other specs read. A separate user's accounts never appear
 * there. The account rides a Dovecot the whole suite shares (any username with
 * the shared password gets its own empty maildir), so no fixture server is
 * involved — and a spec that needs a mail server advertising different
 * SPECIAL-USE flags names the lane instead of standing one up.
 */
import { ApiClient, fetchBearerToken, signUp, waitFor } from "./api.js";
import {
	baseUrl,
	defaultImapLane,
	type ImapLane,
	imap,
	mintImapUser,
	registerImapLane,
	smtpFromStack,
} from "./env.js";
import { appendMessages, type Message } from "./imap.js";

interface StorageStateCookie {
	name: string;
	value: string;
	domain: string;
	path: string;
	expires: number;
	httpOnly: boolean;
	secure: boolean;
	sameSite: "Lax";
}

export interface StorageState {
	cookies: StorageStateCookie[];
	origins: never[];
}

/**
 * The account fields that make a send leave the process, pointed at the sink
 * both lanes run. Without `smtpEnabled` the worker resolves every outbox row to
 * `blocked` and nothing reaches the wire, so an account created without these
 * can only ever be read from.
 *
 * Every isolated run gets them, and there is no way to ask for an account
 * without them: a spec that sends and one that does not want the same account,
 * and an opt-in only existed while a send had nowhere to land. The shared
 * onboarded account is the one that cannot send, which is what
 * `standalone.spec.ts` reads when it asserts compose says so for itself instead
 * of leaving a dead Send button.
 *
 * No SMTP password: the sink accepts any credential, and leaving it off is what
 * exercises the ordinary shape where SMTP reuses the IMAP secret. No
 * `smtpStartTls` either: the sink doesn't offer STARTTLS, so nothing would be sent.
 */
const sendingEnabled = {
	smtpEnabled: true,
	smtpHost: smtpFromStack.host,
	smtpPort: smtpFromStack.port,
	smtpTls: false,
};

/** An SMTP server as the deployment addresses it. */
export interface SmtpTarget {
	host: string;
	port: number;
}

export interface IsolatedAccountOptions {
	/**
	 * The lane this account submits to, when it is not the one every other
	 * account uses. `rejectingSmtpFromStack` is the other one: it refuses every
	 * recipient, which is how a spec gets a send that fails on the wire rather
	 * than before it. Routed per account and not per stack, so the lane a spec
	 * asks for is the lane only that spec's mail goes down.
	 */
	smtp?: SmtpTarget;
	/**
	 * The mail server this account's mailbox lives on, when it is not the one
	 * every other account uses. `namedTrashImapLane` is the other one: nothing on
	 * it advertises \Trash, which is how a spec reaches a Trash role resolved
	 * from a folder's name and nothing else. The suite's own IMAP helpers follow
	 * the account there, so a spec reads the server the app writes to.
	 */
	imap?: ImapLane;
}

export interface IsolatedRun {
	email: string;
	password: string;
	token: string;
	accountId: string;
	imapUser: string;
	inboxId: string;
	/** Auth for a browser context driven as this user (`browser.newContext({ storageState })`). */
	storageState: StorageState;
}

export const cookiesToStorageState = (cookie: string): StorageState => ({
	cookies: cookie.split("; ").map((pair) => {
		const separator = pair.indexOf("=");
		return {
			name: pair.slice(0, separator),
			value: pair.slice(separator + 1),
			domain: new URL(baseUrl).hostname,
			path: "/",
			expires: -1,
			httpOnly: true,
			secure: baseUrl.startsWith("https:"),
			sameSite: "Lax" as const,
		};
	}),
	origins: [],
});

export interface IsolatedAccount {
	accountId: string;
	/** The IMAP username, which is also the address this identity sends from. */
	imapUser: string;
	inboxId: string;
}

/**
 * Connect one mailbox to a user, as an identity it can send from.
 *
 * A second call adds a second identity, which is what makes "the account a
 * message left from" a question at all: a one-account instance's only account
 * is also its first, so answering from the account the message reached and
 * answering from the head of the list produce the same bytes (#819). A second
 * account is safe here for the reason the isolated user exists at all — nothing
 * outside this run reads that user's account list, so the per-account screens
 * every other spec reads are untouched.
 *
 * @param seed Mail put in the mailbox before the account is connected. Mail
 * appended after onboarding does not reliably reach the classification path on
 * a triggered sync, so a spec whose subject is the category of its fixtures has
 * to seed here or it measures that instead.
 */
export const connectIsolatedAccount = async (
	api: ApiClient,
	label: string,
	seed: Message[] = [],
	{ smtp, imap: lane = defaultImapLane }: IsolatedAccountOptions = {},
): Promise<IsolatedAccount> => {
	const imapUser = mintImapUser();
	registerImapLane(imapUser, lane);
	if (seed.length > 0) await appendMessages(imapUser, seed);
	const { accountId } = await api.createAccount({
		email: imapUser,
		displayName: label,
		username: imapUser,
		password: imap.password,
		imapHost: lane.stack.host,
		imapPort: lane.stack.port,
		imapTls: false,
		imapStartTls: false,
		...sendingEnabled,
		...(smtp && { smtpHost: smtp.host, smtpPort: smtp.port }),
	});
	await api.triggerSync(accountId);
	const boxes = await waitFor(
		() => api.listMailboxes(accountId),
		(list) => list.some((box) => box.fullPath === "INBOX"),
		{ timeoutMs: 90_000, what: `the INBOX of ${label} to sync` },
	);
	const inbox = boxes.find((box) => box.fullPath === "INBOX");
	if (!inbox) throw new Error("unreachable: INBOX matched but not found");

	return { accountId, imapUser, inboxId: inbox.mailboxId };
};

/** @param seed Seeded into the run's first account, as `connectIsolatedAccount` describes. */
export const provisionIsolatedRun = async (
	label: string,
	seed: Message[] = [],
	options: IsolatedAccountOptions = {},
): Promise<IsolatedRun> => {
	const credentials = {
		email: `e2e-iso-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@remit.test`,
		password: "e2e-password-1234",
		name: label,
	};
	const cookie = await signUp(credentials);
	const token = await fetchBearerToken(cookie);
	const api = new ApiClient({ ...credentials, token });

	const account = await connectIsolatedAccount(api, label, seed, options);

	return {
		email: credentials.email,
		password: credentials.password,
		token,
		accountId: account.accountId,
		imapUser: account.imapUser,
		inboxId: account.inboxId,
		storageState: cookiesToStorageState(cookie),
	};
};

/**
 * An identifier in the form the document declares: a UUID re-encoded base36 to
 * a fixed 25 characters, which is what every reader id is on the wire. A
 * shorter stand-in is refused by the format before the import sees it.
 */
export const mintStoredId = (): string =>
	Array.from(
		{ length: 25 },
		() =>
			"0123456789abcdefghijklmnopqrstuvwxyz"[Math.floor(Math.random() * 36)],
	).join("");
