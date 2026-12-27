/**
 * remit-mailbox-service
 *
 * IMAP mailbox synchronization service for Remit
 */

export {
	type AccountCredentialsDeps,
	type ConnectionStateValue,
	type CredentialResolution,
	encryptRefreshToken,
	hasSignInEnded,
	hasStoredCredential,
	type MissingCredential,
	resolveConnectionCredentials,
	type StoredCredentialFields,
	shownConnection,
} from "./account-credentials.js";
export {
	hasChildren,
	isNoSelect,
	type ParsedAttributes,
	parseImapAttributes,
} from "./attribute-mapper.js";
export {
	BodyParseError,
	parseMessageBody,
} from "./body-parse.js";
export {
	type BodySyncFolder,
	type BodySyncLogger,
	BodySyncService,
	type ConnectionGetter,
	extractSnippet,
	type FetchBodyResult,
	type PlacementConfig,
	type QuarantineConfig,
	type SyncBodiesResult,
	TEXT_IS_LATE_AFTER_MS,
} from "./body-sync.js";
export {
	type BodySyncQueueConfig,
	type BodySyncQueueLogger,
	BodySyncQueueService,
	type RequestBodySyncInput,
	type SyncMessageBodyEvent,
} from "./body-sync-queue.js";
export {
	isMessageBodySyncBroken,
	type ResolveExhaustedBodySyncDeps,
	type ResolveExhaustedBodySyncInput,
	type ResolveExhaustedBodySyncResult,
	resolveExhaustedBodySyncFailures,
} from "./body-sync-terminal.js";
export {
	CLASSIFICATION_LABEL_NAMES,
	type ClassificationLabelDeps,
	ensureClassificationLabels,
} from "./classification-labels.js";
export {
	type ClassifierStatsDeps,
	type ClassifierStatsOutcome,
	readClassifierStats,
} from "./classifier/classifier-stats.js";
export {
	classifyParsedMessage,
	extractPrimaryFromEmail,
} from "./classify-message.js";
// Connection factory
export {
	type ConnectionScope,
	connectionScope,
	createConnection,
	createConnectionWithCredentials,
} from "./connection-factory.js";
// Connection testing
export {
	type ImapTestConfig,
	testImapConnection,
} from "./connection-test.js";
export { contentHashOf } from "./content-hash.js";
export { type DateFacet, sentDateRange } from "./date-facet.js";
export {
	departedOf,
	MIN_CUT_OFF,
	unlistedRowsOf,
} from "./departed-rows.js";
export {
	type CreatedFilter,
	createFilter,
	type FilterPage,
	type FilterPatch,
	listAccountFilters,
	listFilters,
	type NewFilter,
	resolveFilterUpdate,
	updateFilter,
} from "./filter-operations.js";
export { extractListId, normalizeListId } from "./filters/list-id.js";
export {
	type FilterConfig,
	type FilterDecision,
	type FilterLogger,
	FilterPipeline,
	moveDestination,
	type PreparedFilters,
} from "./filters/pipeline.js";
export {
	compareFilterPrecedence,
	evaluateRule,
	type FilterMessage,
	type FilterPrecedence,
	orderFilters,
	type RuleNarrowing,
	ruleNarrowing,
} from "./filters/rule.js";
export {
	ENVELOPES_PER_FETCH,
	type FindMailDeps,
	isStoredMailAt,
	type MailFinder,
	type MailSearch,
	mailFinderFor,
	type ReadMails,
	readMails,
	type SearchedFolder,
	type SoughtMail,
	type StrayRow,
	soughtMailsOf,
	strayRowsOf,
} from "./find-mail.js";
export {
	type FlagPushConfig,
	type FlagPushEvent,
	type FlagPushLogger,
	type FlagPushOperationValue,
	FlagPushService,
} from "./flag-push.js";
export {
	type FlagPushTerminalOutcome,
	type ResolveExhaustedFlagPushDeps,
	type ResolveExhaustedFlagPushInput,
	type ResolveExhaustedFlagPushResult,
	resolveExhaustedFlagPushFailure,
} from "./flag-push-terminal.js";
export {
	type FlagQueueConfig,
	type FlagQueueLogger,
	FlagQueueService,
	type UpdateFlagsInput,
	type UpdateFlagsResult,
} from "./flag-queue.js";
export {
	type CreateFolderDeps,
	changeFolderPath,
	createFolder,
	type FolderPathChange,
	type FolderPathDeps,
	type FolderPathOutcome,
	type NewFolder,
	type NewFolderOutcome,
	ownedFolder,
} from "./folder-operations.js";
export {
	type FolderPlacementLookup,
	resolveFolderPlacement,
} from "./folder-placement.js";
export {
	type ForwardedHeaders,
	forwardedHeaders,
	NO_HEADERS_READ,
} from "./forwarded-headers.js";
export {
	classifyByHeaders,
	extractAuthenticity,
	extractAuthResult,
	extractHasListUnsubscribe,
	extractProviderSpam,
	type MessageAuthenticity,
	type MessageAuthResult,
	type MessageProviderSpam,
} from "./heuristics/classifyByHeaders.js";
export {
	classifyPlacement,
	decidePlacement,
	type FolderPlacement,
	type PlacementAction,
	type PlacementDecision,
	type PlacementDestination,
	type PlacementVerdict,
} from "./heuristics/classifyPlacement.js";
export { SOCIAL_DOMAINS } from "./heuristics/socialDomains.js";
export { TRANSACTIONAL_DOMAINS } from "./heuristics/transactionalDomains.js";
export { withoutPictures } from "./html-pictures.js";
export { htmlToText } from "./html-text.js";
// IMAP connection (ImapFlow-based)
export { ImapFlowConnection } from "./imapflow-connection.js";
export {
	type AdoptLabelFolderDeps,
	type CreateLabelDeps,
	createLabelWithFolders,
	joinLabelFolders,
	type LabelFolder,
	type LabelFolderDeps,
	type LabelWithFolders,
	labelFoldersFor,
	type NewLabel,
	type RemitRootDeps,
	reconcileRemitFolders,
} from "./label-folders.js";
export {
	backfillListIds,
	type ListIdBackfillCheckpoint,
	type ListIdBackfillCheckpointStore,
	type ListIdBackfillDeps,
	type ListIdBackfillLogger,
	type ListIdBackfillOptions,
	type ListIdBackfillProgress,
	type ListIdBackfillResult,
	type ListIdBackfillTotals,
} from "./list-id-backfill.js";
export { couldBeSameMail } from "./mail-identity.js";
export {
	guardConnectionCursor,
	guardMailboxCursor,
	isCursorRebuildNeeded,
	type MailboxCursorCheck,
	type MailboxCursorGuardDeps,
	MailboxCursorPausedError,
} from "./mailbox-cursor.js";
export {
	type CursorRebuildMatchResult,
	type CursorRebuildSnapshot,
	matchCursorRebuild,
} from "./mailbox-cursor-rebuild.js";
export { folderInFlight } from "./mailbox-intent.js";
export {
	type CreateMailboxInput,
	type DeleteMailboxInput,
	type MailboxManagementLogger,
	MailboxManagementService,
	parseMailboxPath,
	type RenameMailboxInput,
	validateMailboxOperation,
	validateMailboxPath,
} from "./mailbox-management.js";
export {
	EVERY_MAILBOX_STATE,
	isFolderMutationInFlight,
	isMailboxMutationInFlight,
} from "./mailbox-presence.js";
export {
	type CreateMailboxQueueInput,
	type EnqueueMailboxManagement,
	fifoMailboxManagement,
	type MailboxManagementEvent,
	type MailboxQueueConfig,
	type MailboxQueueLogger,
	MailboxQueueService,
	standardMailboxManagement,
} from "./mailbox-queue.js";
export type { RenamedFolder } from "./mailbox-rename-settle.js";
export {
	MailboxSyncService,
	type SyncAccountInfo,
} from "./mailbox-sync.js";
export {
	CUT_OFF,
	FolderCreateSettleError,
	FolderDeleteSettleError,
	FolderGoneUpstreamError,
	FolderKeptError,
	FolderRenameSettleError,
	isFolderClosedUpstream,
	isFolderUnlistedUpstream,
	isMailboxPresentUpstream,
	isMailboxRefusedUpstream,
	upstreamFailureReason,
} from "./mailbox-upstream.js";
export {
	denormalizeMessageCategory,
	type MessageCategoryDenormalizeDeps,
	type MessageCategoryDenormalizeInput,
	type MessageCategoryValue,
} from "./message-category.js";
export {
	confirmationOf,
	type DeleteMessagesOutcome,
	type DeleteOptions,
	type MessageMoveConfig,
	type MessageMoveLogger,
	type MessageMoveQueueEvent,
	MessageMoveService,
	type MovedMessage,
	type MoveMessagesOutcome,
	type MoveOptions,
	NoTrashMailboxError,
	requireTrashMailbox,
	StaleTrashAppointmentError,
	TrashChangedError,
	type TrashContents,
	UnconfirmedTrashMailboxError,
} from "./message-move.js";
export { isMessageGoneFromOpenMailbox } from "./message-presence.js";
export {
	type BodyPartMaterializer,
	type BodyReadMiss,
	type BodyReadMissDeps,
	type BodyReadMissInput,
	type BodySyncCue,
	type MaterializeLogger,
	openStoredPart,
	type PartFilter,
	readStoredParts,
	resolveBodyReadMiss,
	type StoredParts,
	type StoredPartsDeps,
} from "./message-read.js";
export {
	type ImapConnectionFactory,
	MessageSyncService,
	type QueueBodies,
	type SyncedMessage,
	type SyncMessagesResult,
} from "./message-sync.js";
export {
	type DestinationDeps,
	type MoveDestination,
	type MovedGroup,
	type MoveMessagesDeps,
	type MoveTarget,
	moveMessagesTo,
	movePlanned,
	type PlannedMove,
	resolveMoveDestination,
} from "./move-messages.js";
export {
	backApplyNeverSpam,
	type NeverSpamBackApplyDeps,
	type NeverSpamBackApplyResult,
} from "./never-spam-back-apply.js";
export {
	type OrganizeJobDeps,
	type OrganizeJobLogger,
	type OrganizeJobOwner,
	type OrganizeJobPredicate,
	type OrganizeJobRequest,
	queueOrganizeJob,
} from "./organize-job.js";
export {
	type CompleteOutboxAttachmentInput,
	type CompleteOutboxAttachmentOutcome,
	type CopyOutboxAttachmentInput,
	type InlineOutboxAttachmentReservation,
	type MintOutboxAttachmentInput,
	type MintOutboxAttachmentOutcome,
	OUTBOX_ATTACHMENT_MAX_COUNT,
	OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES,
	type OutboxAttachmentConfig,
	type OutboxAttachmentRejectionDetail,
	type OutboxAttachmentRejectionReasonValue,
	type OutboxAttachmentReservation,
	OutboxAttachmentService,
	type RenewOutboxAttachmentInput,
} from "./outbox-attachment.js";
export {
	FALLBACK_CONTENT_TYPE,
	normalizeAttachmentContentType,
	sanitizeAttachmentFilename,
} from "./outbox-attachment-filename.js";
export {
	type CreateDraftInput,
	type OutboxQueueConfig,
	type OutboxQueueLogger,
	OutboxQueueService,
	type SendMessageEvent,
	type UpdateDraftInput,
} from "./outbox-queue.js";
export { canArriveTwice, outboxReasonOf } from "./outbox-status.js";
export {
	folderInAccount,
	type MessageOwnershipClient,
	ownedAccount,
	ownedMessages,
	ownedMessagesByAccount,
	settledFolder,
	withinOneAccount,
} from "./ownership.js";
export {
	type PlacementMoveConfig,
	type PlacementMoveLogger,
	type PlacementMovePushEvent,
	PlacementMoveService,
} from "./placement-move.js";
export {
	type PlacementMoveTerminalOutcome,
	type ResolveExhaustedPlacementMoveDeps,
	type ResolveExhaustedPlacementMoveInput,
	type ResolveExhaustedPlacementMoveResult,
	resolveExhaustedPlacementMoveFailure,
} from "./placement-move-terminal.js";
export {
	awaitsMoveBetween,
	awaitsOwnErase,
	carriesForeignUid,
	isBeingErased,
	isGivenBack,
	isPlacementUnsettled,
	lacksSource,
	mayBeErased,
	type PlacementBinding,
	placementBindingOf,
	sourcesOfWaitingCopies,
	uidMailboxIdOf,
} from "./placement-settled.js";
export {
	type QuarantineContext,
	QuarantinedUids,
	type QuarantineFailure,
	type QuarantineLogger,
	type QuarantineMessageShape,
	QuarantineService,
	resolveMailboxRole,
	shapeFromMessageData,
} from "./quarantine.js";
export { recognisedUids } from "./recognised-mail.js";
export {
	type AccessMode,
	accept,
	invalid,
	type Refusable,
	type Refusal,
	type Refused,
	refuse,
} from "./refusal.js";
export {
	discoverRemitRoot,
	generateRemitRootName,
	isRemitRootName,
	REMIT_ROOT_ALPHABET,
	REMIT_ROOT_SUFFIX,
	type RemitRootCandidate,
	type RemitRootLogger,
	remitRootName,
} from "./remit-root.js";
export {
	type RestoreSourcePlacementDeps,
	type RestoreSourcePlacementInput,
	type RestoreSourcePlacementOutcome,
	restoreSourcePlacement,
} from "./restore-source-placement.js";
export { backfillSearchText } from "./search-text-backfill.js";
export {
	outcomesOf,
	settleSideBySide,
	sideBySide,
} from "./side-by-side.js";
export {
	extractSearchText,
	extractSnippetFromEmail,
	generateSnippet,
	removeQuotedContent,
} from "./snippet.js";
export { classifyDisplayNameCorrespondence } from "./spam/display-name.js";
export {
	RdapClient,
	type RdapFetch,
	type SpamConfig,
} from "./spam/index.js";
export {
	RESCAN_LIMIT,
	type RescanAccount,
	type RescanDeps,
	type RescanInput,
	RescanService,
} from "./spam/rescan.js";
export {
	type NeverSpamGrant,
	NoJunkMailboxError,
	type SpamReportConfig,
	type SpamReportLogger,
	type SpamReportParams,
	SpamReportService,
} from "./spam-report.js";
export { storageUntilRemoved } from "./storage-until-removed.js";
export {
	type ServerUids,
	type SyncWarningContext,
	type SyncWarningRound,
	SyncWarningService,
} from "./sync-warning.js";
export {
	buildThreadMessageTrashUpdate,
	type ThreadMessageRowState,
} from "./thread-message-rows.js";
export type {
	FlatMailboxInfo,
	IImapConnection,
	ImapBoxStatus,
	ImapConnectionConfig,
	ImapConnectionState,
	ImapNamespace,
	ImapNamespaces,
	ImapTransport,
	MailboxSyncResult,
	MailConnectionErrorKind,
	MailCredentials,
} from "./types.js";
export {
	ExpungeRefusedError,
	FlagRefusedError,
	MailConnectionError,
	MailLeftFolderError,
	MoveBrokenOffError,
	OtherMailMarkedError,
} from "./types.js";
