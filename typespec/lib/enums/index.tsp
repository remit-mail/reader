// RFC 2822 Header Enums
import "./AddressRole.tsp";
import "./AddressFlagKey.tsp";
import "./AddressTrustFlag.tsp";
import "./ReferenceType.tsp";

// IMAP Enums
import "./MessageDraftKind.tsp";
import "./MessageFlag.tsp";
import "./ConnectionState.tsp";
import "./NamespaceType.tsp";
import "./MailboxAttribute.tsp";
import "./MailboxSpecialUse.tsp";
import "./MailboxSyncStatus.tsp";
import "./CanonicalMailboxRole.tsp";
import "./FolderAppointmentSource.tsp";

// MIME Enums
import "./MediaType.tsp";
import "./TransferEncoding.tsp";
import "./ContentDisposition.tsp";
import "./MultipartSubtype.tsp";

// Storage Enums
import "./StorageType.tsp";
import "./ContentEncoding.tsp";

// Thread Enums
import "./StarColor.tsp";

// Message Status Enums
import "./MessageStatus.tsp";
import "./MessageSyncStatus.tsp";
import "./OutboxMessageStatus.tsp";
import "./OutboxAttachmentRejectionReason.tsp";
import "./OutboxAttachmentState.tsp";
import "./MessageCategory.tsp";
import "./MessageClassificationState.tsp";
import "./SenderTrust.tsp";
import "./SenderOverride.tsp";

// Account Enums
import "./AccountAuthType.tsp";
import "./AccountConfigState.tsp";
import "./AccountService.tsp";
import "./AccountSettingName.tsp";
import "./AccountSignInState.tsp";
import "./OutsideClassification.tsp";
import "./OutsideClassificationAnswer.tsp";
import "./SyncPhase.tsp";
import "./AccountExportState.tsp";
import "./OrganizeJobState.tsp";

// Configuration import (#1021)
import "./ConfigImportState.tsp";
import "./ConfigImportRefKind.tsp";
import "./ConfigImportMode.tsp";
import "./ConfigImportOnExisting.tsp";

// Authentication Enums
import "./AuthResultVerdict.tsp";
import "./DisplayNameCorrespondence.tsp";

// API Enums
import "./SortOrder.tsp";
import "./SidebarRowKind.tsp";

// Smart Organize Enums (RFC 030, RFC 034)
import "./FilterScope.tsp";
import "./FilterState.tsp";
import "./FilterDisabledReason.tsp";
import "./FilterMatchOperator.tsp";
import "./FilterClauseField.tsp";
import "./FilterRuleMatch.tsp";
import "./FilterRuleHeader.tsp";
import "./FilterRuleAddressPart.tsp";
import "./LabelColor.tsp";
import "./LabelAction.tsp";

// Message quarantine (issue #72)
import "./QuarantineFailureStage.tsp";
import "./PeopleErrorCode.tsp";
import "./QuarantineFailureCode.tsp";

// Sync warnings (issue #1400)
import "./SyncWarningStage.tsp";
import "./SyncWarningState.tsp";

// Calendar Enums (issue #15)
import "./CalendarColor.tsp";
import "./CalendarComponentSet.tsp";
import "./CalendarSource.tsp";
import "./CalendarChangeKind.tsp";
import "./CalendarChangeState.tsp";
import "./CalendarChangeChoice.tsp";
import "./CalendarEventStatus.tsp";
import "./CalendarTransparency.tsp";
import "./CalendarParticipation.tsp";
import "./CalendarAttendeeRole.tsp";
import "./CalendarAttendeeStatus.tsp";
import "./RecurrenceScope.tsp";
import "./ZoneCertainty.tsp";

// Calendar Suggestion Enums (issue #1033 stage 0.3)
import "./CalendarAnswerOvertaken.tsp";
import "./CalendarInviteAnswer.tsp";
import "./CalendarInviteMethod.tsp";
import "./CalendarSuggestionSource.tsp";
import "./CalendarSuggestionState.tsp";

import "./ClassificationPresetId.tsp";
import "./ClassificationAdapterShape.tsp";
import "./ClassificationPresetGroup.tsp";
import "./ClassificationFailureKind.tsp";
import "./ClassificationField.tsp";
import "./ClassificationLabel.tsp";
import "./ClassificationValueSource.tsp";
import "./ClassificationUnrunnableReason.tsp";

// Spam and phishing (RFC 041)
import "./ProviderSpamVerdict.tsp";
import "./RescanFailureCode.tsp";
import "./SpamAction.tsp";
import "./SpamFailureKind.tsp";
import "./SpamJudgeName.tsp";
import "./SpamKind.tsp";
import "./SpamLabelPlacement.tsp";
import "./SpamModelOutcome.tsp";
import "./SpamReasonName.tsp";
import "./SpamSenderScreenRule.tsp";
