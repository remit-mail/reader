import type {
	AccountConfigSchema,
	AccountSchema,
	AddressSchema,
	BodyPartParameterSchema,
	BodyPartSchema,
	CalendarChangeSchema,
	CalendarCollectionSchema,
	CalendarEventIndexSchema,
	CalendarFeedTokenSchema,
	CalendarObjectSchema,
	CalendarSuggestionSchema,
	CalendarTaskSchema,
	ConfigImportSchema,
	ConfigImportUnresolvedRefSchema,
	DomainRegistrationSchema,
	EnvelopeAddressSchema,
	EnvelopeSchema,
	FilterRuleV1Schema,
	FilterSchema,
	LabelMailboxSchema,
	LabelSchema,
	MailboxLockSchema,
	MailboxSchema,
	MailboxSpecialUseEntrySchema,
	MailboxSpecialUseSchema,
	MessageFlagPushSchema,
	MessageFlagSchema,
	MessageLabelSchema,
	MessagePlacementMoveSchema,
	MessageRecordSchema,
	OrganizeJobRequestSchema,
	OutboxAttachmentSchema,
	OutboxMessageSchema,
	OutboxSchedulingPartSchema,
	QuarantineSchema,
	RawMessageStorageSchema,
	RescanFailureSchema,
	RescanResultSchema,
	RescanSuccessSchema,
	SenderSignerStandingSchema,
	SpamCheckedSchema,
	SpamFailedSchema,
	SpamRequestSchema,
	SpamSettingsSchema,
	SyncWarningSchema,
	ThreadMessageSchema,
} from "@remit/api-zod-schemas";
import type { ReferenceType, SenderTrust } from "@remit/domain-enums";
import type { z } from "zod";

export type ResultList<T> = {
	items: T[];
	continuationToken: string | undefined;
};

/**
 * Page shape for internal, non-API-facing pagination (e.g. the scheduled-sync
 * tick paging through every account). `cursor` is a raw backend-native token —
 * unlike `ResultList.continuationToken` it carries no salt/tamper check, since
 * it never crosses a trust boundary. `null` means no further pages.
 */
export type AccountSchedulerPage = {
	items: AccountItem[];
	cursor: string | null;
};

export type ListOptions = {
	limit?: number;
	continuationToken?: string;
};

export type AccountItem = z.infer<typeof AccountSchema>;
export type AccountConfigItem = z.infer<typeof AccountConfigSchema>;
export type MailboxItem = z.infer<typeof MailboxSchema>;
/** What a folder is, without its counts and sync state. */
export type MailboxSummary = Pick<
	MailboxItem,
	"mailboxId" | "accountId" | "fullPath" | "specialUse" | "syncStatus"
>;
export type ThreadMessageItem = z.infer<typeof ThreadMessageSchema>;
/** A listed row with the store position right after it, to resume from. */
export type PositionedThreadMessage = ThreadMessageItem & { position: string };
export type OutboxMessageItem = z.infer<typeof OutboxMessageSchema>;
export type OutboxAttachmentItem = z.infer<typeof OutboxAttachmentSchema>;
export type OutboxSchedulingPartItem = z.infer<
	typeof OutboxSchedulingPartSchema
>;

/** One mail of an account: what leads to its rows, and the folder it is in. */
export interface AccountMail {
	messageId: string;
	/** Absent while a sync has stored the mail and not yet listed it. */
	threadMessageId?: string;
	accountId: string;
	mailboxId: string;
	mailboxPath: string;
	uidValidity: number;
	uid: number;
	status: MessageItem["status"];
	/** Where its text is. Mails that are copies of each other share one text. */
	bodyStorageKey?: string;
}

/** A mail that no folder leads to, and whether it says itself that it is of the account that was asked for. */
export interface MailWithoutFolder {
	messageId: string;
	isOfAccount: boolean;
}

/** A mail whose text is not stored, and where the mail server has it. */
export interface MailWithoutText {
	messageId: string;
	mailboxId: string;
	uidValidity: number;
	uid: number;
}

/**
 * The scheduling part an outbox message is created with. Its `outboxMessageId`
 * and `accountConfigId` are the message's own.
 */
export type CreateOutboxSchedulingPartInput = Pick<
	OutboxSchedulingPartItem,
	"calendarObjectId" | "recipient" | "method" | "sequence" | "icalData"
>;
export type MessageItem = z.infer<typeof MessageRecordSchema>;
/** A stored mail a sighting may turn out to be: what identifies it, and where its row stands. */
export type IdentityCandidate = Pick<
	MessageItem,
	| "messageId"
	| "mailboxId"
	| "uid"
	| "status"
	| "originalMailboxId"
	| "originalUid"
	| "internalDate"
	| "rfc822Size"
	| "contentHash"
	| "bodyStorageKey"
	| "updatedAt"
> &
	Partial<
		Pick<
			ThreadMessageItem,
			"messageIdHeader" | "sentDate" | "fromEmail" | "subject"
		>
	> & {
		/** The mail's own Date. Without one, `sentDate` is when the server got the mail. */
		dateRaw?: string;
		/** The folder that lists the mail, see {@link MailPlace}. */
		listedIn?: string;
		/** The folder of this row was removed or renamed elsewhere, so the row stands nowhere. */
		folderIsGone: boolean;
	};
export type ClassifierScoreItem = MessageItem["classifierScores"][number];
export type MessageSpamVerdict = MessageItem["spamVerdict"];
export type MessageBodyOrigin = NonNullable<
	NonNullable<MessageItem["authResult"]>["bodyOrigin"]
>;
export type MessageFlagItem = z.infer<typeof MessageFlagSchema>;
export type BodyPartItem = z.infer<typeof BodyPartSchema>;
export type MessageReferenceItem = {
	messageReferenceId: string;
	messageId: string;
	envelopeId: string;
	messageIdValue: string;
	referenceType: string;
	referenceOrder: number;
	createdAt: number;
	updatedAt: number;
};
export type MessageReferenceInput = Pick<
	MessageReferenceItem,
	"messageIdValue" | "referenceOrder"
> & { referenceType: (typeof ReferenceType)[keyof typeof ReferenceType] };
export type EnvelopeAddressItem = z.infer<typeof EnvelopeAddressSchema>;
export type BodyPartParameterItem = z.infer<typeof BodyPartParameterSchema>;
export type RawMessageStorageItem = z.infer<typeof RawMessageStorageSchema>;
export type EnvelopeItem = z.infer<typeof EnvelopeSchema>;
export type MailboxLockItem = z.infer<typeof MailboxLockSchema>;
export type MailboxSpecialUseItem = z.infer<
	typeof MailboxSpecialUseEntrySchema
>;
export type AddressItem = z.infer<typeof AddressSchema>;
export type LabelItem = z.infer<typeof LabelSchema>;
export type MessageLabelItem = z.infer<typeof MessageLabelSchema>;
export type LabelMailboxItem = z.infer<typeof LabelMailboxSchema>;
export type PutLabelMailboxInput = Pick<
	LabelMailboxItem,
	"labelId" | "accountId" | "mailboxId"
>;
export type FilterRuleV1Item = z.infer<typeof FilterRuleV1Schema>;
export type FilterTestItem = FilterRuleV1Item["test"];
type StoredFilter = z.infer<typeof FilterSchema>;
export type FilterItem = Omit<
	StoredFilter,
	"rule" | "matchOperator" | "literalClauses"
> & {
	rule: FilterRuleV1Item;
};
export type FilterClauses = Pick<
	StoredFilter,
	"matchOperator" | "literalClauses"
>;
export type FilterClauseItem = FilterClauses["literalClauses"][number];
export type MessagePlacementMoveItem = z.infer<
	typeof MessagePlacementMoveSchema
>;
export type MessageFlagPushItem = z.infer<typeof MessageFlagPushSchema>;
export type QuarantineItem = z.infer<typeof QuarantineSchema>;
export type QuarantineMimeNodeItem = QuarantineItem["structure"][number];

/**
 * What a caller supplies to quarantine a message.
 *
 * `quarantineId` is absent on purpose. The column carries a random-id default
 * (the house pattern for every entity here), so an input that merely allowed
 * the id would let a writer omit it, take a fresh random one on every retry,
 * and turn the idempotent write this record depends on into an accumulating
 * pile of rows that the derived-id lookup never finds. The repository derives
 * it from the four fields that name the message, which are all required here.
 */
export type QuarantineUpsertInput = Omit<
	QuarantineItem,
	"quarantineId" | "createdAt" | "updatedAt" | "structure"
> & { structure?: QuarantineMimeNodeItem[] };

export type SyncWarningItem = z.infer<typeof SyncWarningSchema>;

export type SyncWarningKey = Pick<
	SyncWarningItem,
	| "accountConfigId"
	| "accountId"
	| "mailboxId"
	| "uidValidity"
	| "uid"
	| "stage"
>;

export type MailboxSpecialUseValue = z.infer<typeof MailboxSpecialUseSchema>;

export type AccountSettingValue =
	| { kind: "Boolean"; value: boolean }
	| { kind: "String"; value: string }
	| { kind: "Number"; value: number }
	| { kind: "StringList"; value: string[] }
	| { kind: "Map"; value: Record<string, string> }
	| {
			kind: "MutedFlag";
			value: {
				value: boolean;
				setAt: number;
				setBy?: string;
				expiresAt?: number;
				reason?: string;
			};
	  }
	| { kind: "DailyCount"; value: DailyCount };

export interface DailyCount {
	date: string;
	calls: number;
}

export type AccountSettingItem = {
	accountSettingId: string;
	accountConfigId: string;
	name: string;
	value: AccountSettingValue;
	createdAt: number;
	updatedAt: number;
};

export type AccountExportRequestItem = {
	accountExportRequestId: string;
	accountConfigId: string;
	userId: string;
	state: "Failed" | "Pending" | "Processing" | "Ready";
	createdAt: number;
	updatedAt: number;
	expiresAt?: number;
	objectKey?: string;
	downloadUrl?: string;
	missingMailCount?: number;
	errorMessage?: string;
};

export type AccountDescription = {
	account: AccountItem[];
	mailbox: MailboxItem[];
};

export type AccountConfigDescription = {
	accountConfig: AccountConfigItem[];
	account: AccountItem[];
	address: AddressItem[];
};

export type MessageData = {
	envelope: EnvelopeItem[];
	messageReference: MessageReferenceItem[];
	envelopeAddress: EnvelopeAddressItem[];
	bodyPart: BodyPartItem[];
	bodyPartParameter: BodyPartParameterItem[];
	rawMessageStorage: RawMessageStorageItem[];
};

export type MessageDescription = {
	message: MessageItem[];
	messageFlag: MessageFlagItem[];
	envelope: EnvelopeItem[];
	messageReference: MessageReferenceItem[];
	envelopeAddress: EnvelopeAddressItem[];
	bodyPart: BodyPartItem[];
	bodyPartParameter: BodyPartParameterItem[];
	rawMessageStorage: RawMessageStorageItem[];
};

export type WithMailboxLockResult<T> = {
	executed: boolean;
	result?: T;
};

export type CreateAccountInput = Omit<
	AccountItem,
	| "accountId"
	| "createdAt"
	| "updatedAt"
	| "authType"
	| "provider"
	| "providerAccountId"
	| "smtpEnabled"
	| "smtpHost"
	| "smtpPort"
	| "smtpTls"
	| "smtpStartTls"
	| "smtpUsername"
	| "syncedServices"
	| "grantedScopes"
> & {
	accountId?: string;
	authType?: AccountItem["authType"];
	provider?: AccountItem["provider"];
	providerAccountId?: AccountItem["providerAccountId"];
	syncedServices?: AccountItem["syncedServices"];
	grantedScopes?: AccountItem["grantedScopes"];
	smtpEnabled?: AccountItem["smtpEnabled"];
	smtpHost?: AccountItem["smtpHost"];
	smtpPort?: AccountItem["smtpPort"];
	smtpTls?: AccountItem["smtpTls"];
	smtpStartTls?: AccountItem["smtpStartTls"];
	smtpUsername?: AccountItem["smtpUsername"];
};

export type UpdateAccountInput = Partial<
	Omit<CreateAccountInput, "accountId" | "accountConfigId">
>;

export type RemovableAccountField =
	| "lastError"
	| "lastConnectedAt"
	| "lastSyncAt"
	| "syncPhase"
	| "passwordHash"
	| "smtpPasswordHash"
	| "oauthRefreshTokenHash"
	| "oauthTokenUpdatedAt";

export type CreateAccountConfigInput = Omit<
	AccountConfigItem,
	"accountConfigId" | "createdAt" | "updatedAt" | "state"
> & { accountConfigId?: string; state?: AccountConfigItem["state"] };

export type UpdateAccountConfigInput = Partial<
	Omit<CreateAccountConfigInput, "userId">
>;

export type CreateAccountExportRequestInput = Omit<
	AccountExportRequestItem,
	"accountExportRequestId" | "createdAt" | "updatedAt"
>;

export type UpdateAccountExportRequestInput = Partial<
	Pick<
		AccountExportRequestItem,
		"state" | "expiresAt" | "errorMessage" | "objectKey" | "missingMailCount"
	>
>;

export type OrganizeJobRequestItem = Omit<
	z.infer<typeof OrganizeJobRequestSchema>,
	"rule"
> & { rule: FilterRuleV1Item };

export type CreateOrganizeJobRequestInput = Omit<
	OrganizeJobRequestItem,
	| "organizeJobId"
	| "matchOperator"
	| "literalClauses"
	| "createdAt"
	| "updatedAt"
	| "state"
	| "matchedCount"
	| "appliedCount"
	| "failedCount"
	| "errorMessage"
	| "nextPosition"
	| "remainingCount"
> & { state?: OrganizeJobRequestItem["state"] };

export type UpdateOrganizeJobRequestInput = Partial<
	Pick<
		OrganizeJobRequestItem,
		| "state"
		| "matchedCount"
		| "appliedCount"
		| "failedCount"
		| "errorMessage"
		| "nextPosition"
		| "remainingCount"
	>
>;

export type ConfigImportItem = z.infer<typeof ConfigImportSchema>;
export type ConfigImportUnresolvedRefItem = z.infer<
	typeof ConfigImportUnresolvedRefSchema
>;

export type CreateConfigImportInput = Omit<
	ConfigImportItem,
	"importId" | "createdAt" | "updatedAt" | "state" | "completedAt"
> & {
	state?: ConfigImportItem["state"];
	completedAt?: ConfigImportItem["completedAt"];
};

export type UpsertAccountSettingInput = {
	accountConfigId: string;
	name: string;
	value: AccountSettingValue;
};

export interface ClaimDailyCountInput {
	accountConfigId: string;
	name: string;
	date: string;
	limit: number;
}

export type DailyCountClaim =
	| { state: "Claimed"; calls: number }
	| { state: "AtLimit" };

export type AddressFlags = NonNullable<AddressItem["flags"]>;
export type FlagsMergePatch = {
	[K in keyof AddressFlags]?: AddressFlags[K] | null;
};

export type CreateAddressInput = Omit<
	AddressItem,
	| "addressId"
	| "createdAt"
	| "updatedAt"
	| "flags"
	| "inboundCount"
	| "outboundCount"
	| "replyCount"
	| "lastInboundAt"
	| "lastReplyAt"
> & {
	addressId: string;
	flags?: AddressFlags;
	inboundCount?: AddressItem["inboundCount"];
	outboundCount?: AddressItem["outboundCount"];
	replyCount?: AddressItem["replyCount"];
	lastInboundAt?: AddressItem["lastInboundAt"];
	lastReplyAt?: AddressItem["lastReplyAt"];
};

export type UpdateAddressInput = Partial<
	Omit<CreateAddressInput, "accountConfigId">
>;

export type CreateEnvelopeAddressInput = Omit<
	EnvelopeAddressItem,
	"envelopeAddressId" | "createdAt" | "updatedAt"
>;

export type CreateEnvelopeInput = Omit<
	EnvelopeItem,
	"envelopeId" | "createdAt" | "updatedAt"
> & { envelopeId: string };

/** What a sighting writes about one mail, all of it or none of it. */
export interface SightedMailWrite {
	/** The row the mail was identified as, at the folder and UID it was sighted at. */
	message: CreateMessageInput;
	/**
	 * How the row comes to stand there: it is new, it already does, or it moves
	 * there from the placement the caller read.
	 */
	claim:
		| { kind: "Create" }
		| { kind: "Keep" }
		| { kind: "Move"; from: PlacementPredicate };
	envelope: Omit<CreateEnvelopeInput, "envelopeId" | "messageId">;
	/** Replaces the stored references, unless it is empty. */
	references: MessageReferenceInput[];
	addresses: Omit<CreateEnvelopeAddressInput, "messageId">[];
	bodyParts: BodyPartUpsertInput[];
}

/**
 * Where the mail server has a mail, and where the person sees it. The two differ while
 * a move waits, and nothing else says so.
 */
export interface MailPlace {
	messageId: string;
	/** The folder and the number that the mail server has it at. */
	mailboxId: string;
	uid: number;
	/** The folder that lists it. */
	listedIn: string;
	/** The person confirmed that it is erased from the folder that lists it. */
	isHidden: boolean;
}

/** The flags that a sync read from the server, as changes to what is stored. */
export interface ServerFlagsWrite {
	messageId: string;
	/** Where the row stood when sync read them. */
	at: PlacementPredicate;
	added: string[];
	removed: string[];
	/** What changes in the list. */
	listing?: Pick<ThreadMessageItem, "threadMessageId"> &
		Pick<UpdateThreadMessageInput, "isRead" | "hasStars" | "star">;
}

/** Where a row stands, and nothing about its mail. */
export type RowPlacement = Pick<
	MessageItem,
	| "messageId"
	| "mailboxId"
	| "uid"
	| "status"
	| "syncStatus"
	| "abandonedMutation"
> & {
	/** The folder that lists the mail, see {@link MailPlace}. */
	listedIn: string | null;
};

/** A row whose UID was given out by the folder a rebuild runs on, and what identifies its mail. */
export type RowToRebuild = Pick<
	IdentityCandidate,
	| "messageId"
	| "uid"
	| "internalDate"
	| "rfc822Size"
	| "messageIdHeader"
	| "sentDate"
	| "fromEmail"
	| "subject"
> & { isListed: boolean };

export type UpdateEnvelopeInput = Partial<
	Omit<CreateEnvelopeInput, "messageId">
>;

export type BodyPartParameterUpsertInput = {
	parameterName: string;
	parameterValue: string;
};

export type BodyPartUpsertInput = {
	partPath: string;
	parentPartPath: string | null;
	mediaType: BodyPartItem["mediaType"];
	mediaSubtype: string;
	contentId?: string;
	contentDescription?: string;
	transferEncoding: BodyPartItem["transferEncoding"];
	sizeOctets: number;
	lineCount?: number;
	md5Hash?: string;
	disposition?: BodyPartItem["disposition"];
	dispositionFilename?: string;
	language?: string;
	location?: string;
	isMultipart: boolean;
	multipartSubtype?: BodyPartItem["multipartSubtype"];
	parameters: BodyPartParameterUpsertInput[];
};

/**
 * A mailbox row as an insert states it. `pendingPath` is absent: a create
 * records no rename target (folder-rename-and-delete.md T1), and the transition
 * is the only writer of it.
 */
export type CreateMailboxInput = Omit<
	MailboxItem,
	| "mailboxId"
	| "createdAt"
	| "updatedAt"
	| "namespaceType"
	| "parentMailboxId"
	| "cursorState"
	| "syncStatus"
	| "pendingPath"
	| "syncFailureReason"
> & {
	namespaceType?: MailboxItem["namespaceType"];
	parentMailboxId?: MailboxItem["parentMailboxId"];
	/** Total per RFC 032 (defaults to `normal`) — optional at the input boundary, callers rarely set it explicitly. */
	cursorState?: MailboxItem["cursorState"];
	/** Total per D1 (defaults to `synced`) — the insert paths that record an intent say so; the sweep's discovery insert does not have to. */
	syncStatus?: MailboxItem["syncStatus"];
};

export type CreateMailboxResult =
	| { outcome: "Created"; mailbox: MailboxItem }
	| { outcome: "PathTaken" };

/**
 * Everything about a mailbox that is not its mutation state.
 *
 * `syncStatus` and `pendingPath` are omitted rather than merely discouraged
 * (docs/architecture/folder-rename-and-delete.md D3): where they are gone from
 * the only general-purpose writer, a folder state written without a predicate
 * is a type error rather than a convention someone has to remember. The two
 * doors are `transition` and `transitionSubtree`, and they are the whole set.
 */
export type UpdateMailboxInput = Partial<
	Omit<CreateMailboxInput, "accountId" | "syncStatus">
>;

/**
 * The state a mailbox transition expects to find, as the six states this design
 * defines rather than as the four enum values
 * (docs/architecture/folder-rename-and-delete.md D3). `from` becomes an
 * `IN (…)` term; `wherePendingPath` becomes an equality or an `IS NULL` term,
 * and is omitted only by a caller that genuinely does not care which of the two
 * states sharing a `syncStatus` it is looking at. `recordedBy` is the time in the
 * event of a change: a change that was recorded after it is another one (D10).
 */
export type MailboxStatePredicate = {
	from: readonly MailboxItem["syncStatus"][];
	wherePendingPath?: string | null;
	recordedBy?: number;
};

/**
 * What a winning mailbox transition writes. `pendingPath` takes `null` to
 * clear, and is only honoured at all when the state being written is one that
 * may carry a rename target — a transition to `synced` or `deleting` drops it
 * whatever the caller passes, which is what makes the invariant hold by
 * construction rather than by convention.
 */
export type MailboxTransitionWrite = {
	fullPath?: string;
	pendingPath?: string | null;
	syncFailureReason?: string;
};

export type MailboxTransitionIntent = MailboxStatePredicate & {
	to: MailboxItem["syncStatus"];
	set?: MailboxTransitionWrite;
};

/**
 * A subtree intent recorded all-or-nothing (D6): every row of the subtree takes
 * `newPath` in place of the named folder's path as its `pendingPath`. It
 * carries no `wherePendingPath`: its accepted from-states are `synced` and the
 * two failed variants, and both failed variants are legal starting points.
 */
export type MailboxSubtreeTransitionIntent = {
	from: readonly MailboxItem["syncStatus"][];
	to: MailboxItem["syncStatus"];
	newPath: string;
};

export type CreateMessageInput = Omit<
	MessageItem,
	| "messageId"
	| "envelopeId"
	| "rootBodyPartId"
	| "createdAt"
	| "updatedAt"
	| "status"
	| "syncStatus"
	| "abandonedMutation"
	| "category"
	| "classificationState"
	| "hasListUnsubscribe"
	| "movedByRemit"
	| "classifierScores"
	| "spamVerdict"
	| "spamCleared"
> & {
	messageId: string;
	status?: MessageItem["status"];
	syncStatus?: MessageItem["syncStatus"];
	abandonedMutation?: MessageItem["abandonedMutation"];
	category?: MessageItem["category"];
	classificationState?: MessageItem["classificationState"];
	hasListUnsubscribe?: MessageItem["hasListUnsubscribe"];
	movedByRemit?: MessageItem["movedByRemit"];
	classifierScores?: MessageItem["classifierScores"];
	spamVerdict?: MessageItem["spamVerdict"];
	spamCleared?: MessageItem["spamCleared"];
};

/**
 * Everything about a message that is not its placement.
 *
 * The six placement fields are omitted rather than merely discouraged
 * (docs/architecture/imap-mutations.md R3): where they are gone from the only
 * general-purpose writer, a placement written without a predicate is a type
 * error rather than a convention someone has to remember. `transitionPlacement`,
 * `saveSighted`, `renumberUids` and the settle in `updateUid` are the doors, and
 * they are the whole set.
 */
export type UpdateMessageInput = Partial<
	Omit<
		CreateMessageInput,
		| "mailboxId"
		| "uid"
		| "status"
		| "syncStatus"
		| "abandonedMutation"
		| "originalMailboxId"
		| "originalUid"
		| "authenticity"
		| "placementVerdict"
	>
> & {
	/** `null` clears it: checking a message again can find no signature that counts. */
	authenticity?: CreateMessageInput["authenticity"] | null;
	/** `null` clears it: a later check can clear mail that was kept out of Junk. */
	placementVerdict?: CreateMessageInput["placementVerdict"] | null;
};

/**
 * The placement a transition expects to find, as the caller read it
 * (docs/architecture/imap-mutations.md R3). Every field named here becomes a
 * term of the UPDATE's WHERE clause; what the caller did not read, it does not
 * supply. `syncStatus` takes a set because several of the six placement states
 * share one `status`.
 */
export type PlacementPredicate = {
	status?: MessageItem["status"] | readonly MessageItem["status"][];
	syncStatus?: MessageItem["syncStatus"] | readonly MessageItem["syncStatus"][];
	/** Whose `deleting` mark the row carries. */
	abandonedMutation?: MessageItem["abandonedMutation"];
	mailboxId?: string;
	uid?: number;
	/**
	 * Where the last move took the mail from, `null` for none. A move that gave
	 * up leaves its source here.
	 */
	originalMailboxId?: string | null;
	/**
	 * Only while no delete of any of these folders is recorded. That delete looks
	 * once for mail on its way, so none may start after it.
	 */
	stayingMailboxIds?: readonly string[];
};

/** Why Remit moves a mail by itself. A person's own move has none. */
export type MoveReason = Pick<
	UpdateMessageInput,
	"movedByRemit" | "filterMove" | "placementVerdict" | "placementDecidedAt"
>;

/**
 * What a winning transition writes. `originalMailboxId` and `originalUid` take
 * `null` to clear, which is how a settle spells a dropped pre-move pair. Why
 * Remit moved the mail can go in the same write: a job that is cut off after the
 * move and runs again doesn't find the mail to add it.
 */
export type PlacementTransitionInput = {
	status?: MessageItem["status"];
	syncStatus?: MessageItem["syncStatus"];
	/** Only a new request of the person writes `none` over `copy`. */
	abandonedMutation?: MessageItem["abandonedMutation"] | "NoneButCopy";
	mailboxId?: string;
	uid?: number;
	originalMailboxId?: string | null;
	originalUid?: number | null;
	/**
	 * Lists the message there, in the same batch: a call that stopped between the
	 * row and its listing would leave mail that no list shows, or the wrong one.
	 */
	listedAt?: { mailboxId: string; uid: number };
} & Pick<
	UpdateMessageInput,
	"movedByRemit" | "placementVerdict" | "placementDecidedAt"
>;

export type CreateMessageFlagInput = Omit<
	MessageFlagItem,
	"messageFlagId" | "createdAt" | "updatedAt"
>;

export type PutMessagePlacementMoveInput = Omit<
	MessagePlacementMoveItem,
	"state" | "createdAt" | "updatedAt"
>;

export type PutMessageFlagPushInput = Omit<
	MessageFlagPushItem,
	"state" | "createdAt" | "updatedAt"
>;

export type CreateOutboxMessageInput = Omit<
	OutboxMessageItem,
	| "outboxMessageId"
	| "createdAt"
	| "updatedAt"
	| "ccAddresses"
	| "bccAddresses"
	| "references"
	| "appendedUid"
	| "claimedAt"
	| "mayHaveArrivedAt"
> & {
	ccAddresses?: string[];
	bccAddresses?: string[];
	references?: string[];
};

export type UpdateOutboxMessageInput = Partial<
	Pick<
		OutboxMessageItem,
		| "status"
		| "sentAt"
		| "smtpMessageId"
		| "appendedUid"
		| "toAddresses"
		| "ccAddresses"
		| "bccAddresses"
		| "subject"
		| "textBody"
		| "htmlBody"
		| "inReplyTo"
		| "references"
	>
> & {
	/** `null` removes the stored one. */
	lastError?: string | null | undefined;
	/** `null` removes the stored one. */
	lastSmtpCode?: number | null | undefined;
	/** `null` removes the stored one. */
	missingOriginalId?: string | null | undefined;
};

export type CreateThreadMessageInput = Omit<
	ThreadMessageItem,
	"threadMessageId" | "createdAt" | "updatedAt" | "star" | "category"
> & {
	star?: ThreadMessageItem["star"];
	category?: ThreadMessageItem["category"];
};

export type UpdateThreadMessageInput = Partial<
	Omit<CreateThreadMessageInput, "accountConfigId" | "threadId" | "messageId">
>;

/**
 * One substring criterion over a text column of a ThreadMessage row, named by
 * the column it selects on rather than by whatever rule derived it. `sender`
 * covers the From address and display name together, the same pair
 * `SearchOptions.from` reads.
 *
 * Matching is accent- and case-insensitive substring, identical to the search
 * predicates, so a term is a NARROWING a caller refines further in memory. It
 * may return more than the criterion it stands for and never less — a term an
 * implementation cannot evaluate faithfully is dropped, not approximated.
 */
export type ThreadMessageFieldTerm = {
	field: "sender" | "subject" | "listId";
	contains: string;
};

/**
 * One label: rows in the label's folders, or rows whose message carries the
 * label (a MessageLabel row, applied by a filter or by Remit).
 */
export type LabelScope = { labelId: string; folderMailboxIds: string[] };

export type SearchOptions = {
	query?: string;
	subject?: string;
	from?: string;
	unread?: boolean;
	starred?: boolean;
	attachments?: boolean;
	/**
	 * Whether the From address is muted, as a three-state filter: `false`
	 * excludes muted senders, `true` keeps only them, absent filters nothing.
	 *
	 * The one criterion here that is not a column on the ThreadMessage row —
	 * muting is a flag on the Address, reached through the row's `fromEmail` —
	 * and it is a predicate rather than a pass over a page for the same reason
	 * every other criterion is: a caller that hides muted mail while counting
	 * with it in states a number larger than the list it renders (#1137).
	 */
	muted?: boolean;
	/**
	 * Any-of set over the denormalized `category` column on the ThreadMessage
	 * row. An empty or absent set means no category filter. `uncategorized` is
	 * a member like any other — the column is NOT NULL with that default, so it
	 * names "no category" rather than standing for absence (issue #45). It
	 * matches mail the classifier has not reached and mail it declined to
	 * categorize alike; `Message.classificationState` is what separates those,
	 * and no read path filters on it (issue #331).
	 */
	category?: ThreadMessageItem["category"][];
	/**
	 * Any-of set over the trust derived from the From address flags: `vip`
	 * when the vip flag is set, else `wellknown` when that flag is set, else
	 * `unknown`, including a sender with no Address row. An empty or absent set
	 * means no trust filter.
	 */
	senderTrust?: (typeof SenderTrust)[keyof typeof SenderTrust][];
	/**
	 * Matches the Message row authenticity `dkimMismatch` signal. A message
	 * without one matches neither value, and `false` also needs the checked
	 * `signerDomain`, which older rows lack.
	 */
	dkimMismatch?: boolean;
	label?: LabelScope;
	/**
	 * The message date facet, over the row's `sentDate` in epoch millis:
	 * `sentAfter` is inclusive, `sentBefore` exclusive, and either alone is an
	 * open range.
	 */
	sentAfter?: number;
	sentBefore?: number;
};

export type SentDateRange = Pick<SearchOptions, "sentAfter" | "sentBefore">;

export type CreateLabelInput = Omit<
	LabelItem,
	"labelId" | "normalizedName" | "createdAt" | "updatedAt" | "color"
> & { color?: LabelItem["color"] };

export type UpdateLabelInput = Partial<
	Pick<LabelItem, "name" | "normalizedName" | "color">
>;

export type CreateMessageLabelInput = Omit<
	MessageLabelItem,
	"messageLabelId" | "createdAt" | "updatedAt" | "appliedByFilterId"
> & { appliedByFilterId?: MessageLabelItem["appliedByFilterId"] };

export type CreateFilterInput = Omit<
	FilterItem,
	| "filterId"
	| "createdAt"
	| "updatedAt"
	| "state"
	| "disabledReason"
	| "ruleChangedAt"
	| "actionChangedAt"
	| "priority"
	| "stop"
	| "actionLabelId"
	| "actionMailboxId"
> & {
	state?: FilterItem["state"];
	disabledReason?: FilterItem["disabledReason"];
	priority?: FilterItem["priority"];
	stop?: FilterItem["stop"];
	actionLabelId?: FilterItem["actionLabelId"];
	actionMailboxId?: FilterItem["actionMailboxId"];
};

// ruleChangedAt is never client-supplied: FilterService derives it, bumping
// only when the predicate, the action, scope, or expiresAt is present in the
// update (RFC 034 Decision 3.2, reader #266) — a cosmetic `name` rename must
// not move it. actionChangedAt is likewise server-derived, bumping only for
// the narrower predicate/action subset (reader #384) that exclusive-move
// precedence reads. `scope` is updatable here (reader
// #266): the handler resolves the merged scope/expiresAt/ttl/state before
// calling through to the repo, so this type must carry `scope` as a valid
// key, unlike the API-facing `UpdateFilterInput` for that same reason.
export type UpdateFilterInput = Partial<
	Omit<CreateFilterInput, "accountConfigId">
>;

export type CalendarCollectionItem = z.infer<typeof CalendarCollectionSchema>;
export type CalendarObjectItem = z.infer<typeof CalendarObjectSchema>;
export type CalendarEventIndexItem = z.infer<typeof CalendarEventIndexSchema>;
export type CalendarTaskItem = z.infer<typeof CalendarTaskSchema>;

/**
 * A whole task resource, every projected column supplied with the `icalData`
 * it was projected from. `calendarTaskId` derives from calendarId +
 * resourceName.
 */
export type PutCalendarTaskInput = Omit<
	CalendarTaskItem,
	"calendarTaskId" | "createdAt" | "updatedAt"
>;

// `calendarId` is derived from accountConfigId + urlSegment, and syncSequence
// starts at zero and only ever moves through the collection's own bump — so
// neither is ever supplied here. The fetch bookkeeping starts empty and only
// moves through an update after a fetch.
export type CreateCalendarCollectionInput = Omit<
	CalendarCollectionItem,
	| "calendarId"
	| "syncSequence"
	| "createdAt"
	| "updatedAt"
	| "color"
	| "componentSet"
	| "source"
	| "timezone"
	| "subscriptionUrl"
	| "subscriptionEnabled"
	| "subscriptionCheckedAt"
	| "subscriptionFetchedAt"
	| "subscriptionError"
	| "accountId"
	| "remoteCalendarId"
	| "syncCursor"
	| "readOnly"
	| "watchedUntil"
> & {
	color?: CalendarCollectionItem["color"];
	componentSet?: CalendarCollectionItem["componentSet"];
	source?: CalendarCollectionItem["source"];
	timezone?: CalendarCollectionItem["timezone"];
	subscriptionUrl?: CalendarCollectionItem["subscriptionUrl"];
	subscriptionEnabled?: CalendarCollectionItem["subscriptionEnabled"];
};

export type UpdateCalendarCollectionInput = Partial<
	Pick<
		CalendarCollectionItem,
		| "displayName"
		| "color"
		| "timezone"
		| "subscriptionEnabled"
		| "subscriptionCheckedAt"
		| "subscriptionFetchedAt"
		| "subscriptionError"
		| "syncCursor"
		| "readOnly"
		| "watchedUntil"
	>
>;

/** A calendar the provider listed for an account. It starts without a cursor. */
export type ConnectCalendarInput = Pick<
	CalendarCollectionItem,
	| "accountConfigId"
	| "accountId"
	| "remoteCalendarId"
	| "displayName"
	| "color"
	| "timezone"
	| "readOnly"
	| "subscriptionEnabled"
>;

export type CalendarChangeItem = z.infer<typeof CalendarChangeSchema>;

/**
 * A whole change, `attempt` included: a field that is left out is stored as
 * absent. The account is the one of the calendar, so it isn't given.
 */
export type PutCalendarChangeInput = Omit<
	CalendarChangeItem,
	"accountId" | "createdAt" | "updatedAt"
>;

export type CalendarFeedTokenItem = z.infer<typeof CalendarFeedTokenSchema>;

// `feedTokenId` is derived from `calendarId`, which is what makes one active
// token per calendar structural rather than enforced. `rotatedAt` is the
// repository's to stamp: only it can tell a mint from a replacement.
export type PutCalendarFeedTokenInput = Omit<
	CalendarFeedTokenItem,
	"feedTokenId" | "rotatedAt" | "createdAt" | "updatedAt"
>;

/**
 * A whole calendar resource. Every projected column is supplied together with
 * the `icalData` it was projected from — the repository never derives one from
 * the other, so the projection can only ever be produced by the one place that
 * owns it (`@remit/calendar-service`) and can never drift from the bytes.
 *
 * `calendarObjectId` is derived from calendarId + resourceName, so this is an
 * upsert: writing the same resource twice rewrites its own row.
 */
export type PutCalendarObjectInput = Omit<
	CalendarObjectItem,
	"calendarObjectId" | "createdAt" | "updatedAt"
>;

/**
 * One expanded occurrence. Written only as part of a full replacement of a
 * resource's occurrences — there is no single-occurrence write, because a row
 * here is never authoritative and never edited in place.
 */
export type CalendarOccurrenceInput = Omit<
	CalendarEventIndexItem,
	"calendarId" | "calendarObjectId" | "createdAt" | "updatedAt"
>;

export type CalendarSuggestionItem = z.infer<typeof CalendarSuggestionSchema>;

/**
 * A whole suggestion, as the producer read it out of a message. Every field is
 * derived from the message — nothing here is client-supplied — and
 * `suggestionId` is derived from messageId + bodyPartId + icalUid, so this is
 * an upsert: re-reading the same message rewrites its own row rather than
 * stacking a second card on the message.
 *
 * `state` and `acceptedCalendarObjectId` are excluded: a producer only ever
 * writes a `Pending` suggestion, and the two fields that record what a person
 * decided move exclusively through `settle`, so a re-sync can never walk an
 * answered card back to Pending. `supersededByMessageId` moves only through
 * `supersedeIfPending`, with the state it explains.
 */
export type PutCalendarSuggestionInput = Omit<
	CalendarSuggestionItem,
	| "suggestionId"
	| "state"
	| "acceptedCalendarObjectId"
	| "supersededByMessageId"
	| "createdAt"
	| "updatedAt"
>;

export type SenderSignerStandingItem = z.infer<
	typeof SenderSignerStandingSchema
>;

/**
 * One message observed arriving for a `(senderKey, signerDomain)` pair.
 *
 * `observedAt` is supplied rather than taken from the clock so a caller
 * replaying a body-sync batch records the arrival's own time, and so the
 * `firstSeenAt`-immutability contract is assertable without sleeping.
 */
export type ObserveSenderSignerStandingInput = {
	accountConfigId: string;
	senderKey: string;
	signerDomain: string;
	observedAt: number;
};

export type SpamRequest = z.infer<typeof SpamRequestSchema>;
export type SpamResponse =
	| z.infer<typeof SpamCheckedSchema>
	| z.infer<typeof SpamFailedSchema>;
export type SpamSettingsItem = z.infer<typeof SpamSettingsSchema>;
export type SpamThresholds = SpamSettingsItem["thresholds"];
export type SpamLabelPlacementValue = SpamSettingsItem["spamPlacement"];

export type SpamReason = z.infer<typeof SpamCheckedSchema>["reasons"][number];

export type RescanResultItem = z.infer<typeof RescanResultSchema>;
export type RescanSuccessItem = z.infer<typeof RescanSuccessSchema>;
export type RescanFailureItem = z.infer<typeof RescanFailureSchema>;

export type DomainRegistrationItem = z.infer<typeof DomainRegistrationSchema>;
export type PutDomainRegistrationInput = Pick<
	DomainRegistrationItem,
	"domainRegistrationId" | "registration"
>;
