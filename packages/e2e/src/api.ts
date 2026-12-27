/**
 * A client for the deployment's public HTTP surface, written against the
 * documented contract rather than the repo's generated client — the suite has
 * to fail when the contract changes, which a shared client would hide.
 */
import type {
	RemitImapAccountSignIn,
	RemitImapCalendarEventInstance,
	RemitImapCalendarEventResponse,
	RemitImapCalendarFeedResponse,
	RemitImapCalendarResponse,
	RemitImapCalendarSuggestionResponse,
	RemitImapCalendarTaskResponse,
	RemitImapCreateCalendarEventInput,
	RemitImapCreateCalendarInput,
	RemitImapMessageSpamVerdict,
	RemitImapOpenCalendarChange,
	RemitImapRecurrenceScope,
	RemitImapResolveCalendarChangeInput,
	RemitImapUpdateCalendarEventInput,
} from "@remit/api-http-client";
import { baseUrl, isOutside } from "./env.js";
import { rememberLogin } from "./state.js";

export interface Credentials {
	email: string;
	password: string;
	name: string;
}

export interface Mailbox {
	mailboxId: string;
	fullPath: string;
	/** The RFC 6154 designations the server advertises, e.g. `["\\Sent"]`. */
	specialUse?: string[];
	messageCount?: number;
	highWaterMarkUid: number;
	/** `pending` until the imap-worker confirms the folder on the server, then `synced`. */
	syncStatus?: "synced" | "pending" | "failed" | "deleting";
	/**
	 * Where a rename is aiming. The folder keeps `fullPath` — the path the mail
	 * server holds — until the RENAME lands, so this is the only field that says
	 * a rename is in flight rather than a create.
	 */
	pendingPath?: string;
	syncFailureReason?: string;
	/** The mail server refused STATUS on this folder at the last mailbox sync. */
	statusRefused?: boolean;
}

/**
 * One mailbox's entry in the account's sync status. This is the deployment's
 * own account of a folder: how far its message sync got, and when it last ran.
 * `lastSyncedAt` is stamped on every message-sync round, empty round included,
 * so it is a cursor a spec can wait for an advance of rather than guessing how
 * long a round takes.
 */
export interface MailboxSyncProgress {
	mailboxId: string;
	fullPath: string;
	phase: string;
	messagesTotal: number;
	messagesSynced: number;
	highWaterMarkUid: number;
	lastSyncedAt?: number;
}

export interface AccountSyncStatus {
	accountId: string;
	syncPhase?: string;
	mailboxCountTotal?: number;
	mailboxCountSynced?: number;
	syncRequestedAt?: number;
	/** When the mail server last refused a change that Remit had taken. */
	lastChangeUndoneAt?: number;
	mailboxes: MailboxSyncProgress[];
}

/** The phases the worker writes while a sync round is actually running. */
const SYNC_IN_PROGRESS = new Set([
	"discovering_mailboxes",
	"syncing_inbox",
	"syncing_others",
]);

/**
 * One canonical role and the folder the deployment resolves it to. `mailboxId`
 * is absent when the account holds no folder for the role at all.
 */
export interface FolderAppointment {
	role: string;
	source: string;
	mailboxId?: string;
}

export interface Thread {
	threadId: string;
	messageId: string;
	mailboxId: string;
	subject?: string;
	fromEmail?: string;
	isRead?: boolean;
	hasStars?: boolean;
	/**
	 * Header-derived category. Carries `uncategorized` until the message is
	 * body-classified; omitted only when the underlying message row cannot be
	 * resolved, which is why it stays optional here.
	 */
	category?: string;
}

export interface ThreadMessage {
	spamVerdict?: RemitImapMessageSpamVerdict;
	threadMessageId: string;
	messageId: string;
	mailboxId: string;
	subject?: string;
	fromEmail?: string;
	fromName?: string;
	sentDate?: number;
	authenticity?: {
		fromDomain: string;
		dkimMismatch: boolean;
	};
}

export interface Address {
	addressId: string;
	normalizedEmail: string;
	displayName?: string;
	flags?: {
		blocked?: { value: boolean };
	};
}

/**
 * One outbox entry as the server holds it. This is the message that goes on the
 * wire — compose has already serialized its document into the two body fields —
 * so it is what a spec about the body asserts against, rather than anything the
 * editor says about itself.
 *
 * `lastError` is the sentence a send that ended badly left behind, and the only
 * account of it the user is given; a status that settled without one is a
 * failure the app never explained.
 */
export interface OutboxRow {
	outboxMessageId: string;
	accountId: string;
	subject?: string;
	status: string;
	lastError?: string;
	htmlBody?: string;
	textBody?: string;
	toAddresses?: string[];
	ccAddresses?: string[];
	/** The mail a forward still misses. Absent once the original is in it. */
	missingOriginalId?: string;
}

export interface SyncWarning {
	syncWarningId: string;
	mailboxId: string;
	uid: number;
	stage: "Header" | "Body";
	attempts: number;
}

export interface WarningList {
	entries: Array<{ quarantineId: string; mailboxId: string }>;
	warnings: SyncWarning[];
	warningsTotal: number;
}

export interface MessageBodyPart {
	mediaType: string;
	mediaSubtype: string;
	disposition?: string;
	dispositionFilename?: string;
	sizeOctets: number;
}

export interface MessageSummary {
	messageId: string;
	mailboxId: string;
	spamReport?: { reportedAt: number };
}

/** Where the row's own lifecycle stands. `moving` is the one a dependent write
 *  has to wait out: the row carries the destination mailbox with the SOURCE
 *  folder's uid until the mail server confirms the copy, so its folder and uid
 *  do not name the same message. */
export type MessageStatus = "active" | "deleting" | "deleted" | "moving";

/** Read it with `status`, never alone — every handler writes `failed` on an
 *  ordinary transient attempt before a redelivery that usually succeeds.
 *  `abandoned` is the give-up value: nothing is coming for that row
 *  (`docs/architecture/imap-mutations.md` R3). */
export type MessageSyncStatus = "synced" | "pending" | "failed" | "abandoned";

/**
 * One search hit, narrowed to what a spec reads off it: which message, and
 * whether the mutation it is under has settled. The pair is on every message
 * row of the read model since #1144.
 */
export interface MatchingMessage {
	messageId: string;
	status: MessageStatus;
	syncStatus: MessageSyncStatus;
}

export interface Filter {
	filterId: string;
	name: string;
	scope: "Standing" | "Temporary";
	state: "Active" | "Expired" | "Disabled";
	disabledReason:
		| "None"
		| "UserDisabled"
		| "AwaitingFolder"
		| "FolderCreateFailed"
		| "FolderMissing";
	expiresAt?: string;
	actionMailboxId: string;
}

export interface CreateFilterInput {
	name: string;
	scope: "Standing" | "Temporary";
	expiresAt?: string;
	matchOperator?: "And" | "Or";
	literalClauses?: { field: "From" | "Subject" | "HasWords"; value: string }[];
	actionLabelId?: string;
	actionMailboxId?: string;
}

export type OrganizeJobState = "Pending" | "Running" | "Complete" | "Failed";

export interface OrganizeJob {
	organizeJobId: string;
	state: OrganizeJobState;
	matchedCount: number;
	appliedCount: number;
	failedCount: number;
}

export interface UpdateFilterInput {
	name?: string;
	state?: "Active" | "Disabled";
	scope?: "Standing" | "Temporary";
	expiresAt?: string;
	matchOperator?: "And" | "Or";
	literalClauses?: { field: "From" | "Subject" | "HasWords"; value: string }[];
	actionLabelId?: string;
	actionMailboxId?: string;
}

export interface Label {
	labelId: string;
	name: string;
	color: string;
}

export type OpenCalendarChange = RemitImapOpenCalendarChange;
export type Calendar = RemitImapCalendarResponse;
export type CalendarEventInstance = RemitImapCalendarEventInstance;
export type CreateCalendarEventInput = RemitImapCreateCalendarEventInput;
export type UpdateCalendarEventInput = RemitImapUpdateCalendarEventInput;
export type CreateCalendarInput = RemitImapCreateCalendarInput;
export type CalendarSuggestion = RemitImapCalendarSuggestionResponse;
export type CalendarTask = RemitImapCalendarTaskResponse;
export type CalendarFeed = RemitImapCalendarFeedResponse;
/** The stored resource a write comes back as, which is what a delete names. */
export type CalendarEventResource = RemitImapCalendarEventResponse;

/**
 * Which occurrences a scoped write reaches, and the occurrence it is anchored
 * at. `All` needs no anchor and is the default.
 */
export interface RecurrenceScopeInput {
	scope: RemitImapRecurrenceScope;
	/** The `recurrenceId` a listing returned for the occurrence. */
	recurrenceId?: string;
}

export interface ConfigAccount {
	accountId: string;
	email: string;
	authType: string;
	syncedServices: string[];
	isActive: boolean;
	connectionState: string;
	imapHost: string;
	imapPort: number;
	smtpHost: string;
	smtpPort: number;
	grantedScopes: string[];
	signIn?: RemitImapAccountSignIn;
}

export interface ConfigDescription {
	accounts: ConfigAccount[];
	pendingImport?: { importId: string; folderPaths: string[] };
}

export interface ConfigExport {
	schemaVersion: number;
	document: Record<string, unknown>;
}

export interface ConfigImportItem {
	section: string;
	key: string;
	verdict: string;
	reason?: string;
}

export interface ConfigImportReport {
	importId?: string;
	valid: boolean;
	schemaVersion: number;
	applied: boolean;
	items: ConfigImportItem[];
	errors: ApiErrorBody[];
	warnings: ApiErrorBody[];
	accountsNeedingCredentials: string[];
}

interface ResultList<T> {
	items: T[];
	continuationToken?: string;
}

/**
 * The flat error body the API emits: `message` for a human, and — only where
 * the endpoint promised one — a stable `code` a client branches on with
 * `details` it words its own copy from. A spec asserting a refusal reads the
 * code and the details, never the message.
 */
export interface ApiErrorBody {
	message?: string;
	code?: string;
	details?: Record<string, string>;
}

/**
 * The outbox statuses the API will delete — the same ones the queue accepts.
 * An account with no SMTP configured leaves its entries `blocked`, which is
 * exactly what a spec that opened compose against one produces.
 */
const REMOVABLE_OUTBOX_STATUSES = new Set([
	"draft",
	"failed",
	"blocked",
	"unfiled",
]);

const cookieHeader = (response: Response): string =>
	response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");

/**
 * Sign up a brand-new user. Every run gets its own, so a run never inherits
 * another run's accounts, mail, or read state.
 */
export const signUp = async (credentials: Credentials): Promise<string> => {
	const response = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: baseUrl },
		body: JSON.stringify(credentials),
	});
	if (!response.ok) {
		throw new Error(
			`sign-up failed: ${response.status} ${await response.text()}`,
		);
	}
	const cookie = cookieHeader(response);
	if (isOutside) rememberLogin(credentials.email, cookie);
	return cookie;
};

export const signIn = async (
	credentials: Pick<Credentials, "email" | "password">,
): Promise<string> => {
	const response = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: baseUrl },
		body: JSON.stringify(credentials),
	});
	if (!response.ok) {
		throw new Error(
			`sign-in failed: ${response.status} ${await response.text()}`,
		);
	}
	return cookieHeader(response);
};

/**
 * Exchange the session cookie for the RS256 bearer token the gateway verifies.
 * This is the same two-step the browser client performs.
 */
export const fetchBearerToken = async (cookie: string): Promise<string> => {
	const response = await fetch(`${baseUrl}/api/auth/token`, {
		headers: { cookie },
	});
	if (!response.ok) {
		throw new Error(
			`token exchange failed: ${response.status} ${await response.text()}`,
		);
	}
	const body = (await response.json()) as { token?: string };
	if (!body.token) throw new Error("token exchange returned no token");
	return body.token;
};

/**
 * Mint a fresh bearer from stored credentials: sign in for a session cookie,
 * then exchange it for the token — the same two-step global setup ran once. The
 * client calls this to recover after its bearer expires mid-run.
 */
export const login = (
	credentials: Pick<Credentials, "email" | "password">,
): Promise<string> => signIn(credentials).then(fetchBearerToken);

/**
 * What the client needs to keep talking to the gateway for a whole run: the
 * bearer it starts with, and the credentials to mint a new one when that bearer
 * expires. Both the shared `RunState` and an isolated run satisfy this shape.
 */
export interface ApiSession {
	email: string;
	password: string;
	token: string;
}

/**
 * The query a scoped write is addressed by. `All` is the server's default and
 * carries no anchor, so it is spelled out only when a caller means it.
 */
const calendarEventScopeQuery = (
	calendarId: string,
	scope?: RecurrenceScopeInput,
): string =>
	new URLSearchParams({
		calendarId,
		...(scope === undefined ? {} : { scope: scope.scope }),
		...(scope?.recurrenceId === undefined
			? {}
			: { recurrenceId: scope.recurrenceId }),
	}).toString();

export class ApiClient {
	private token: string;
	private reminting?: Promise<string>;

	constructor(private readonly session: ApiSession) {
		this.token = session.token;
	}

	/**
	 * The gateway-verified bearer lives 15 minutes; a saturated run outlasts it,
	 * after which every request comes back 401. Re-mint once and replay — only a
	 * 401 triggers this, so any other failure still surfaces on the first try.
	 */
	async request(
		method: string,
		path: string,
		body?: unknown,
	): Promise<Response> {
		const response = await this.send(method, path, body);
		if (response.status !== 401) return response;
		await this.reauthenticate();
		return this.send(method, path, body);
	}

	private send(
		method: string,
		path: string,
		body?: unknown,
	): Promise<Response> {
		return fetch(`${baseUrl}/api${path}`, {
			method,
			headers: {
				authorization: `Bearer ${this.token}`,
				origin: baseUrl,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	}

	/**
	 * Concurrent pollers all see the same expired bearer at once; the in-flight
	 * promise is a latch so they share one re-mint instead of stampeding the
	 * sign-in endpoint. The latch clears when the re-mint settles, so a later
	 * expiry mints again.
	 */
	private reauthenticate(): Promise<string> {
		if (!this.reminting) {
			this.reminting = login(this.session)
				.then((token) => {
					this.token = token;
					return token;
				})
				.finally(() => {
					this.reminting = undefined;
				});
		}
		return this.reminting;
	}

	private async json<T>(
		method: string,
		path: string,
		body?: unknown,
	): Promise<T> {
		const response = await this.request(method, path, body);
		if (!response.ok) {
			throw new Error(
				`${method} ${path} failed: ${response.status} ${await response.text()}`,
			);
		}
		return (await response.json()) as T;
	}

	createAccount(
		input: Record<string, unknown>,
	): Promise<{ accountId: string }> {
		return this.json("POST", "/accounts", input);
	}

	deleteAccount(accountId: string): Promise<Response> {
		return this.request("DELETE", `/accounts/${accountId}`);
	}

	testConnection(
		input: Record<string, unknown>,
	): Promise<{ imapSuccess: boolean; imapError?: string }> {
		return this.json("POST", "/accounts/test-connection", input);
	}

	listWarnings(): Promise<WarningList> {
		return this.json("GET", "/me/quarantine");
	}

	triggerSync(accountId: string): Promise<{ requestedAt: number }> {
		return this.json("POST", `/accounts/${accountId}/sync`);
	}

	/**
	 * The same PATCH the settings panel makes. A spec that needs an account
	 * configured a particular way — writing languages, a signature — sets it
	 * here rather than clicking through settings on the way to its own subject.
	 */
	updateAccount(
		accountId: string,
		body: Record<string, unknown>,
	): Promise<{ accountId: string }> {
		return this.json("PATCH", `/accounts/${accountId}`, body);
	}

	/**
	 * What the deployment believes about its own sync. A spec waiting on synced
	 * state reads this rather than only the thing it wants to see appear: it
	 * carries whether the sync ran at all, so a wait that does not settle can say
	 * which of the two happened.
	 */
	getSyncStatus(accountId: string): Promise<AccountSyncStatus> {
		return this.json("GET", `/accounts/${accountId}/sync/status`);
	}

	/** Until the account's sync status reports no round running. */
	async waitForSyncIdle(
		accountId: string,
		what: string,
		{ timeoutMs = 45_000 }: { timeoutMs?: number } = {},
	): Promise<AccountSyncStatus> {
		return waitFor(
			() => this.getSyncStatus(accountId),
			(status) => !SYNC_IN_PROGRESS.has(status.syncPhase ?? "idle"),
			{ timeoutMs, what },
		);
	}

	/**
	 * Ask for a sync and wait until that round, or a later one, has completed.
	 * Every folder that had something to sync is drained by then. A round that
	 * ends in an error is asked for again.
	 */
	async completeSyncRound(
		accountId: string,
		{ timeoutMs = 120_000 }: { timeoutMs?: number } = {},
	): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		let askedAt: number | undefined;

		while (Date.now() < deadline) {
			const triggered = await this.triggerSync(accountId).catch(
				() => undefined,
			);
			askedAt ??= triggered?.requestedAt;
			const since = askedAt ?? Number.POSITIVE_INFINITY;
			const completed = await waitFor(
				() => this.getSyncStatus(accountId),
				(status) =>
					(status.syncRequestedAt ?? 0) >= since &&
					status.syncPhase === "complete",
				{
					timeoutMs: Math.min(20_000, Math.max(deadline - Date.now(), 1_000)),
					intervalMs: 1_000,
					what: "the requested sync round to complete",
				},
			).then(
				() => true,
				() => false,
			);
			if (completed) return;
		}

		throw new Error(
			`account ${accountId} completed no sync round within ${timeoutMs}ms of being asked`,
		);
	}

	/**
	 * The same bulk move the reading pane's move picker issues. Specs use it to
	 * put a message back where they found it: the suite runs serially over one
	 * shared mailbox, and several specs assert the inbox holds exactly the
	 * seeded set.
	 */
	moveMessages(
		messageIds: string[],
		destinationMailboxId: string,
	): Promise<{
		successCount: number;
		failureCount: number;
		messages?: { messageId: string; mailboxId: string; link: string }[];
	}> {
		return this.json("POST", "/messages/move", {
			messageIds,
			destinationMailboxId,
		});
	}

	/**
	 * Block the sender and move to Junk in one call — the unified report-spam
	 * action (replacing the old separate Block + Mark spam).
	 */
	reportSpam(
		messageIds: string[],
	): Promise<{ successCount: number; failureCount: number }> {
		return this.json("POST", "/messages/report-spam", { messageIds });
	}

	/** Undo a report-spam: clear the sender block and restore the original mailbox. */
	notSpam(
		messageIds: string[],
	): Promise<{ successCount: number; failureCount: number }> {
		return this.json("POST", "/messages/not-spam", { messageIds });
	}

	/** The RFC 822 source the server holds for a message, as the "view source" action reads it. */
	async getRawMessage(messageId: string): Promise<string> {
		const result = await this.json<{ raw: string }>(
			"GET",
			`/messages/${messageId}/raw`,
		);
		return result.raw;
	}

	async describeMessage(messageId: string): Promise<MessageSummary> {
		const result = await this.json<{ message: MessageSummary }>(
			"GET",
			`/messages/${messageId}`,
		);
		return result.message;
	}

	describeMessageContent(messageId: string): Promise<{
		bodyParts: MessageBodyPart[];
		body?: { state: string; content?: string };
	}> {
		return this.json("GET", `/messages/${messageId}`);
	}

	/** The whole text of a message, with the address that opens it in the app. */
	getMessageText(
		messageId: string,
	): Promise<{ link: string; source: string; text: string }> {
		return this.json("GET", `/messages/${messageId}/text`);
	}

	/** The same read/star PATCH the reading pane issues — proves outbound flag push works at all. */
	updateMessageFlags(
		messageId: string,
		input: { isRead?: boolean; isStarred?: boolean },
	): Promise<{ messageId: string; isRead: boolean; isStarred: boolean }> {
		return this.json("PATCH", `/messages/${messageId}/flags`, input);
	}

	/**
	 * The first account's outbox, paged to exhaustion the way
	 * `searchMatchingMessageIds` pages, narrowed to what a spec may take back:
	 * compose autosaves, so a spec that opens it leaves an entry behind and the
	 * shared account carries it into every later spec. A queued or sent message
	 * is not a spec's to remove, and the server refuses to delete one.
	 */
	async listRemovableOutboxMessages(): Promise<
		Array<{ outboxMessageId: string; subject: string }>
	> {
		const drafts: Array<{ outboxMessageId: string; subject: string }> = [];
		let continuationToken: string | undefined;
		do {
			const query = continuationToken
				? `?continuationToken=${encodeURIComponent(continuationToken)}`
				: "";
			const page = await this.json<{
				items: Array<{
					outboxMessageId: string;
					subject?: string;
					status: string;
				}>;
				continuationToken?: string;
			}>("GET", `/outbox${query}`);
			for (const item of page.items) {
				if (!REMOVABLE_OUTBOX_STATUSES.has(item.status)) continue;
				drafts.push({
					outboxMessageId: item.outboxMessageId,
					subject: item.subject ?? "",
				});
			}
			continuationToken = page.continuationToken;
		} while (continuationToken);
		return drafts;
	}

	getOutboxMessage(outboxMessageId: string): Promise<OutboxRow> {
		return this.json("GET", `/outbox/${outboxMessageId}`);
	}

	/** Save a message to the outbox without sending it, as compose saves a draft. */
	createDraft(input: {
		accountId: string;
		toAddresses: string[];
		subject: string;
		textBody?: string;
	}): Promise<{ outboxMessageId: string; status: string }> {
		return this.json("POST", "/outbox", input);
	}

	/**
	 * Queue a message for sending, the same call compose makes when the user
	 * hits Send. The response is the outbox row as the server accepted it; the
	 * submission happens behind it, on the SMTP queue.
	 */
	sendMessage(input: {
		accountId: string;
		toAddresses: string[];
		subject: string;
		textBody?: string;
		htmlBody?: string;
	}): Promise<{ outboxMessageId: string; status: string }> {
		return this.json("POST", "/outbox", { ...input, sendImmediately: true });
	}

	/**
	 * A draft already gone is the outcome this asks for, so a 404 is a pass: the
	 * app's own discard races this sweep and usually wins.
	 */
	async deleteOutboxMessage(outboxMessageId: string): Promise<void> {
		const response = await this.request("DELETE", `/outbox/${outboxMessageId}`);
		if (response.ok || response.status === 404) return;
		throw new Error(
			`DELETE /outbox/${outboxMessageId} failed: ${response.status} ${await response.text()}`,
		);
	}

	/**
	 * Delete messages the same way the bulk-delete toolbar does. Specs use it to
	 * clean up scratch fixtures a UI-driven delete didn't reach. `permanent`
	 * erases them instead of moving them to Trash, and `expectedMailboxId` leaves
	 * alone any that is not in that folder.
	 */
	deleteMessages(
		messageIds: string[],
		options: { permanent?: boolean; expectedMailboxId?: string } = {},
	): Promise<{
		successCount: number;
		failureCount: number;
		messages?: { messageId: string; mailboxId: string; link: string }[];
	}> {
		return this.json("POST", "/messages/delete", { messageIds, ...options });
	}

	/**
	 * The same call, answered rather than thrown. A delete may be refused with a
	 * coded 409 whose body is the contract under test, and `deleteMessages`
	 * flattens that into a message string a spec cannot branch on.
	 */
	attemptDeleteMessages(messageIds: string[]): Promise<Response> {
		return this.request("POST", "/messages/delete", { messageIds });
	}

	/**
	 * Permanently delete everything in the account's Trash — the call the Empty
	 * Trash strip makes. `deletedCount` is the service's own count, taken off the
	 * same read that marked the rows.
	 */
	emptyTrash(accountId: string): Promise<{ deletedCount: number }> {
		return this.json("POST", `/accounts/${accountId}/trash/empty`);
	}

	/**
	 * Every message currently matching a free-text query in one mailbox, paged
	 * to exhaustion at the write side's own 100-id cap — the same page size
	 * `useEscalatedActions` uses, so a spec can compute "what actually matches
	 * right now" independently of whatever the UI claims. Each hit carries its
	 * settlement pair, which is what tells a match that has landed apart from
	 * one whose move the mail server has yet to confirm.
	 */
	async searchMatchingMessages(
		mailboxId: string,
		query: string,
	): Promise<MatchingMessage[]> {
		const messages: MatchingMessage[] = [];
		let continuationToken: string | undefined;
		do {
			const params = new URLSearchParams({
				order: "desc",
				query,
				limit: "100",
			});
			if (continuationToken) params.set("continuationToken", continuationToken);
			const result = await this.json<ResultList<MatchingMessage>>(
				"GET",
				`/mailboxes/${mailboxId}/threads/search?${params.toString()}`,
			);
			messages.push(...(result.items ?? []));
			continuationToken = result.continuationToken;
		} while (continuationToken);
		return messages;
	}

	/** The same search, taken back as ids alone — what a spec counting or
	 *  deleting the match set wants. */
	async searchMatchingMessageIds(
		mailboxId: string,
		query: string,
	): Promise<string[]> {
		const messages = await this.searchMatchingMessages(mailboxId, query);
		return messages.map((message) => message.messageId);
	}

	/**
	 * The account's role-to-folder map as the deployment resolves it: the user's
	 * appointment, else the server's SPECIAL-USE flag, else a conventional name
	 * matched on the folder's own leaf segment. Read through GET /config, the
	 * one surface that serves the map without writing an appointment first.
	 */
	async listFolderAppointments(
		accountId: string,
	): Promise<FolderAppointment[]> {
		const config = await this.json<{
			accounts?: Array<{
				accountId: string;
				folderAppointments?: FolderAppointment[];
			}>;
		}>("GET", "/config");
		const account = (config.accounts ?? []).find(
			(entry) => entry.accountId === accountId,
		);
		if (!account) {
			throw new Error(`GET /config carried no account ${accountId}`);
		}
		// The map is total — one entry per canonical role — so an absent or empty
		// one is the deployment having stopped serving it, not an account with no
		// special folders.
		if (!account.folderAppointments?.length) {
			throw new Error(`GET /config carried no folder roles for ${accountId}`);
		}
		return account.folderAppointments;
	}

	async listMailboxes(accountId: string): Promise<Mailbox[]> {
		const result = await this.json<ResultList<Mailbox>>(
			"GET",
			`/accounts/${accountId}/mailboxes`,
		);
		return result.items ?? [];
	}

	/**
	 * Create a folder the same way the Settings form and the pickers do. Specs
	 * use it to stand up a move destination without driving the create UI a
	 * second time — the create surface itself is proven in the folder-lifecycle
	 * spec.
	 */
	createMailbox(accountId: string, fullPath: string): Promise<Mailbox> {
		return this.json("POST", `/accounts/${accountId}/mailboxes`, {
			fullPath,
			namespaceType: "personal",
		});
	}

	/**
	 * Create a folder and hold until the mail server confirms it, which is what
	 * the create surface itself does. A role cannot be appointed to a folder
	 * that is still `pending` (#887), so a spec that appoints one waits here.
	 */
	async createSettledMailbox(
		accountId: string,
		fullPath: string,
	): Promise<Mailbox> {
		const created = await this.createMailbox(accountId, fullPath);
		const mailboxes = await waitFor(
			() => this.listMailboxes(accountId),
			(list) =>
				list.some(
					(box) =>
						box.mailboxId === created.mailboxId && box.syncStatus === "synced",
				),
			{ timeoutMs: 60_000, what: `"${fullPath}" to settle on the mail server` },
		);
		const settled = mailboxes.find(
			(box) => box.mailboxId === created.mailboxId,
		);
		if (!settled) throw new Error("unreachable: matched but not found");
		return settled;
	}

	/**
	 * Appoint a canonical role to a folder — the endpoint Settings › Folder
	 * roles calls. Every special-folder lookup reads what this writes, so a spec
	 * uses it to say which folder an operation must land in rather than relying
	 * on the server flag or the folder name.
	 */
	appointFolderRole(
		accountId: string,
		role: string,
		mailboxId: string | null,
	): Promise<unknown> {
		return this.json("PUT", `/accounts/${accountId}/folder-roles/${role}`, {
			mailboxId,
		});
	}

	/**
	 * Rename a folder — the same PATCH the rename control makes. The folder keeps
	 * the path the mail server holds until the RENAME lands.
	 */
	renameMailbox(
		accountId: string,
		mailboxId: string,
		fullPath: string,
	): Promise<Mailbox> {
		return this.json("PATCH", `/accounts/${accountId}/mailboxes/${mailboxId}`, {
			fullPath,
		});
	}

	attemptRenameMailbox(
		accountId: string,
		mailboxId: string,
		fullPath: string,
	): Promise<Response> {
		return this.request(
			"PATCH",
			`/accounts/${accountId}/mailboxes/${mailboxId}`,
			{ fullPath },
		);
	}

	/**
	 * Delete a folder by id — the same endpoint the delete wizard calls. Specs
	 * use it to sweep scratch folders in cleanup. Without `permanent` the server
	 * keeps a folder that holds mail.
	 */
	deleteMailbox(
		accountId: string,
		mailboxId: string,
		{ permanent = false }: { permanent?: boolean } = {},
	): Promise<Response> {
		return this.request(
			"DELETE",
			`/accounts/${accountId}/mailboxes/${mailboxId}${permanent ? "?permanent=true" : ""}`,
		);
	}

	/**
	 * The lookup every per-sender action depends on: given a sender's address,
	 * find that sender's address record. Quick actions PATCH the row this
	 * returns, so a miss here disables them (issue #51).
	 */
	async searchAddresses(query: string): Promise<Address[]> {
		const result = await this.json<ResultList<Address>>(
			"GET",
			`/addresses/search?q=${encodeURIComponent(query)}&limit=10`,
		);
		return result.items ?? [];
	}

	/**
	 * Seed a standing or temporary filter directly against the filter endpoint:
	 * the same `POST /accounts/{id}/filters` the organize sheet ultimately calls.
	 */
	createFilter(accountId: string, input: CreateFilterInput): Promise<Filter> {
		return this.json("POST", `/accounts/${accountId}/filters`, {
			matchOperator: "And",
			literalClauses: [],
			actionLabelId: "None",
			actionMailboxId: "None",
			...input,
		});
	}

	/** Queue a one-time "all like these" back-apply, the organize sheet's Run now. */
	createOrganizeJob(
		accountId: string,
		input: Omit<CreateFilterInput, "name" | "scope" | "expiresAt">,
	): Promise<{ organizeJobId: string; state: OrganizeJobState }> {
		return this.json("POST", `/accounts/${accountId}/organize`, {
			matchOperator: "And",
			literalClauses: [],
			actionLabelId: "None",
			actionMailboxId: "None",
			...input,
		});
	}

	getOrganizeJob(
		accountId: string,
		organizeJobId: string,
	): Promise<OrganizeJob> {
		return this.json("GET", `/accounts/${accountId}/organize/${organizeJobId}`);
	}

	async listFilters(accountId: string): Promise<Filter[]> {
		const result = await this.json<ResultList<Filter>>(
			"GET",
			`/accounts/${accountId}/filters`,
		);
		return result.items ?? [];
	}

	/**
	 * Patch a filter's mutable fields (reader #266: scope and expiresAt joined
	 * name/predicate/action as updatable; the anchor stayed out of the update
	 * surface entirely).
	 */
	updateFilter(
		accountId: string,
		filterId: string,
		input: UpdateFilterInput,
	): Promise<Filter> {
		return this.json(
			"PATCH",
			`/accounts/${accountId}/filters/${filterId}`,
			input,
		);
	}

	deleteFilter(accountId: string, filterId: string): Promise<Response> {
		return this.request("DELETE", `/accounts/${accountId}/filters/${filterId}`);
	}

	createLabel(accountId: string, name: string, color: string): Promise<Label> {
		return this.json("POST", `/accounts/${accountId}/labels`, { name, color });
	}

	/** Put a label on mail by hand, as the label picker does. */
	applyLabel(
		messageIds: string[],
		labelId: string,
	): Promise<{ successCount: number; failureCount: number }> {
		return this.json("POST", "/messages/labels", {
			messageIds,
			labelId,
			action: "Apply",
		});
	}

	async listLabels(accountId: string): Promise<Label[]> {
		const result = await this.json<ResultList<Label>>(
			"GET",
			`/accounts/${accountId}/labels`,
		);
		return result.items ?? [];
	}

	async listCalendars(): Promise<Calendar[]> {
		const result = await this.json<ResultList<Calendar>>("GET", "/calendars");
		return result.items ?? [];
	}

	/**
	 * The occurrences the server expanded over a window — what the grid draws,
	 * asked for the way the grid asks for it. A spec asserting an event exists
	 * reads this rather than the pixels it just clicked: the deployment's own
	 * account of what is on the calendar is the only thing worth proving.
	 */
	async listCalendarEvents(
		from: string,
		to: string,
	): Promise<CalendarEventInstance[]> {
		const query = new URLSearchParams({ from, to });
		const result = await this.json<ResultList<CalendarEventInstance>>(
			"GET",
			`/calendar-events?${query}`,
		);
		return result.items ?? [];
	}

	createCalendar(input: CreateCalendarInput): Promise<Calendar> {
		return this.json("POST", "/calendars", input);
	}

	deleteCalendar(calendarId: string): Promise<Response> {
		return this.request("DELETE", `/calendars/${calendarId}`);
	}

	putCalendarFeed(calendarId: string): Promise<CalendarFeed> {
		return this.json("PUT", `/calendars/${calendarId}/feed`);
	}

	createCalendarEvent(
		input: CreateCalendarEventInput,
	): Promise<CalendarEventResource> {
		return this.json("POST", "/calendar-events", input);
	}

	getCalendarEvent(
		calendarObjectId: string,
		calendarId: string,
	): Promise<CalendarEventResource> {
		return this.json(
			"GET",
			`/calendar-events/${calendarObjectId}?calendarId=${calendarId}`,
		);
	}

	/**
	 * An edit made straight at the API, which is how a spec changes an event
	 * behind the browser's back: no `If-Match`, because the point is to be the
	 * writer who got there first and left the reader holding a stale version.
	 */
	updateCalendarEvent(
		calendarObjectId: string,
		calendarId: string,
		patch: UpdateCalendarEventInput,
		scope?: RecurrenceScopeInput,
	): Promise<CalendarEventResource> {
		return this.json(
			"PATCH",
			`/calendar-events/${calendarObjectId}?${calendarEventScopeQuery(calendarId, scope)}`,
			patch,
		);
	}

	/** The changes in connected calendars that are on their way or were put back. */
	async listOpenCalendarChanges(): Promise<OpenCalendarChange[]> {
		const result = await this.json<ResultList<OpenCalendarChange>>(
			"GET",
			"/calendar-changes",
		);
		return result.items ?? [];
	}

	resolveCalendarChange(
		calendarObjectId: string,
		answer: RemitImapResolveCalendarChangeInput,
	): Promise<CalendarEventResource> {
		return this.json(
			"POST",
			`/calendar-events/${calendarObjectId}/change`,
			answer,
		);
	}

	/** Every suggestion one message produced, whatever became of each. */
	async listMessageCalendarSuggestions(
		messageId: string,
	): Promise<CalendarSuggestion[]> {
		const result = await this.json<ResultList<CalendarSuggestion>>(
			"GET",
			`/messages/${messageId}/calendar-suggestions`,
		);
		return result.items ?? [];
	}

	/** The account's suggestions still waiting on an answer. */
	async listPendingCalendarSuggestions(): Promise<CalendarSuggestion[]> {
		const result = await this.json<ResultList<CalendarSuggestion>>(
			"GET",
			"/calendar-suggestions?state=Pending",
		);
		return result.items ?? [];
	}

	acceptCalendarSuggestion(
		suggestionId: string,
		calendarId: string,
		answer: "Accepted" | "Tentative" = "Accepted",
	): Promise<CalendarSuggestion> {
		return this.json("POST", `/calendar-suggestions/${suggestionId}/accept`, {
			calendarId,
			answer,
		});
	}

	listCalendarTasks(
		from: string,
		to: string,
	): Promise<{ items: CalendarTask[] }> {
		return this.json(
			"GET",
			`/calendar-tasks?${new URLSearchParams({ from, to })}`,
		);
	}

	createCalendarTask(input: Record<string, unknown>): Promise<CalendarTask> {
		return this.json("POST", "/calendar-tasks", input);
	}

	updateCalendarTask(
		task: Pick<CalendarTask, "calendarTaskId" | "calendarId">,
		patch: Record<string, unknown>,
	): Promise<CalendarTask> {
		return this.json(
			"PATCH",
			`/calendar-tasks/${task.calendarTaskId}?calendarId=${task.calendarId}`,
			patch,
		);
	}

	deleteCalendarTask(
		task: Pick<CalendarTask, "calendarTaskId" | "calendarId">,
	): Promise<Response> {
		return this.request(
			"DELETE",
			`/calendar-tasks/${task.calendarTaskId}?calendarId=${task.calendarId}`,
		);
	}

	dismissCalendarSuggestion(
		suggestionId: string,
		muteSender = false,
	): Promise<CalendarSuggestion> {
		return this.json("POST", `/calendar-suggestions/${suggestionId}/dismiss`, {
			muteSender,
		});
	}

	deleteCalendarEvent(
		calendarObjectId: string,
		calendarId: string,
		scope: RecurrenceScopeInput = { scope: "All" },
	): Promise<Response> {
		return this.request(
			"DELETE",
			`/calendar-events/${calendarObjectId}?${calendarEventScopeQuery(calendarId, scope)}`,
		);
	}

	getConfig(): Promise<ConfigDescription> {
		return this.json("GET", "/config");
	}

	/**
	 * The whole configuration as one versioned document — what the Advanced
	 * settings card downloads and what `remit config save` writes.
	 */
	exportConfig(): Promise<ConfigExport> {
		return this.json("GET", "/config/export");
	}

	importConfig(input: {
		document: unknown;
		mode?: "validate" | "apply";
		onExisting?: "abort" | "merge";
	}): Promise<ConfigImportReport> {
		return this.json("POST", "/config/import", input);
	}

	/** The raw response, for a spec asserting the 409 a non-empty instance answers with. */
	attemptImportConfig(input: {
		document: unknown;
		mode?: "validate" | "apply";
		onExisting?: "abort" | "merge";
	}): Promise<Response> {
		return this.request("POST", "/config/import", input);
	}

	async listThreads(mailboxId: string): Promise<Thread[]> {
		const result = await this.json<ResultList<Thread>>(
			"GET",
			`/mailboxes/${mailboxId}/threads`,
		);
		return result.items ?? [];
	}

	/**
	 * The id of the message carrying one subject in a mailbox, once it has
	 * synced. Every spec that seeds mail on the server and then acts on it
	 * through the API starts here, because the sync that picks the append up is
	 * asynchronous: reading the listing once answers about a mailbox the
	 * deployment has not looked at yet.
	 */
	async messageIdForSubject(
		mailboxId: string,
		subject: string,
		wait: WaitLimits = { timeoutMs: 90_000 },
	): Promise<string> {
		const threads = await waitFor(
			() => this.listThreads(mailboxId),
			(items) => items.some((thread) => thread.subject === subject),
			{ ...wait, what: `"${subject}" to sync into the read model` },
		);
		const match = threads.find((thread) => thread.subject === subject);
		if (!match) throw new Error("unreachable: matched but not found");
		return match.messageId;
	}

	/**
	 * The filtered per-mailbox listing the inbox chips issue, paged to
	 * exhaustion so a spec reads the whole match set rather than whatever fits
	 * in one page — which is the distinction the filter itself is about (#306).
	 */
	async searchThreads(
		mailboxId: string,
		query: { category?: string; limit?: number } = {},
	): Promise<Thread[]> {
		const items: Thread[] = [];
		let continuationToken: string | undefined;
		do {
			const params = new URLSearchParams({ order: "desc" });
			if (query.category) params.set("category", query.category);
			if (query.limit !== undefined) params.set("limit", String(query.limit));
			if (continuationToken) params.set("continuationToken", continuationToken);
			const result = await this.json<ResultList<Thread>>(
				"GET",
				`/mailboxes/${mailboxId}/threads/search?${params.toString()}`,
			);
			items.push(...(result.items ?? []));
			continuationToken = result.continuationToken;
		} while (continuationToken);
		return items;
	}

	/**
	 * A whole conversation. The endpoint is deliberately not given a mailbox: a
	 * thread spans every folder the account holds a message in. No `order` is
	 * sent either — oldest first is what the endpoint promises (#81), and the
	 * suite asserts the promise rather than a parameter it passed itself.
	 */
	async listThreadMessages(threadId: string): Promise<ThreadMessage[]> {
		const result = await this.json<ResultList<ThreadMessage>>(
			"GET",
			`/threads/${threadId}/messages`,
		);
		return result.items ?? [];
	}

	/**
	 * The cross-account unified listing. `starred: true` switches it to the
	 * starred scope, which spans every non-muted mailbox rather than the INBOX
	 * narrowing the default listing applies.
	 *
	 * Pages are followed to exhaustion: a page may come back short while still
	 * carrying a continuation token, so "not on the first page" is not an answer
	 * to whether a thread is listed.
	 */
	async listAllThreads(
		query: {
			starred?: boolean;
			limit?: number;
			query?: string;
			accountId?: string;
		} = {},
	): Promise<Thread[]> {
		const items: Thread[] = [];
		let continuationToken: string | undefined;
		do {
			const params = new URLSearchParams();
			if (query.starred !== undefined)
				params.set("starred", String(query.starred));
			if (query.query !== undefined) params.set("query", query.query);
			if (query.accountId !== undefined)
				params.set("accountId", query.accountId);
			if (query.limit !== undefined) params.set("limit", String(query.limit));
			if (continuationToken) params.set("continuationToken", continuationToken);
			const result = await this.json<ResultList<Thread>>(
				"GET",
				`/threads?${params.toString()}`,
			);
			items.push(...(result.items ?? []));
			continuationToken = result.continuationToken;
		} while (continuationToken);
		return items;
	}
}

interface WaitLimits {
	timeoutMs?: number;
	intervalMs?: number;
	/** The most reads to make, failed ones included. */
	attempts?: number;
	/** What the pause between two reads grows by each time. */
	backoff?: number;
}

/** Ten reads over about 25 seconds, for a wait that must not read more often. */
export const TEN_READS: WaitLimits = {
	attempts: 10,
	intervalMs: 50,
	backoff: 2,
};

/**
 * Poll `read` until `accept` holds. Sync is asynchronous end to end — the API
 * accepts a trigger and workers do the work — so every assertion about synced
 * state is a poll, never a sleep.
 *
 * A failing read is a poll that did not succeed yet, not a verdict: a worker
 * restarting mid-run makes the gateway answer 502 for a moment, and giving up on
 * the first one would report that as the feature being broken. The last failure
 * is kept and reported if the deadline passes.
 *
 * The default deadline stays under Playwright's per-test timeout so the message
 * below — which names what was being waited for and what was last seen — is what
 * a reader gets, instead of a bare "test timeout exceeded".
 */
export const waitFor = async <T>(
	read: () => Promise<T>,
	accept: (value: T) => boolean,
	{
		timeoutMs = 30_000,
		intervalMs = 1_000,
		attempts = Number.POSITIVE_INFINITY,
		backoff = 1,
		what = "condition",
	}: WaitLimits & { what?: string } = {},
): Promise<T> => {
	const started = Date.now();
	const deadline = started + timeoutMs;
	let last: T | undefined;
	let lastError: unknown;
	let pauseMs = intervalMs;
	for (let reads = 1; Date.now() < deadline; reads += 1) {
		const attempt = await read().then(
			(value) => ({ ok: true as const, value }),
			(error: unknown) => ({ ok: false as const, error }),
		);
		if (attempt.ok) {
			last = attempt.value;
			lastError = undefined;
			if (accept(last)) return last;
		} else {
			lastError = attempt.error;
		}
		if (reads >= attempts) break;
		await new Promise((resolve) => setTimeout(resolve, pauseMs));
		pauseMs *= backoff;
	}
	const seen = lastError
		? `last read failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`
		: `last value: ${JSON.stringify(last)}`;
	throw new Error(
		`timed out after ${Date.now() - started}ms waiting for ${what}; ${seen}`,
	);
};
