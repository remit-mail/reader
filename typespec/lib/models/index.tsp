// Account Layer
import "./Account.tsp";
import "./AccountSetting.tsp";
import "./FolderAppointment.tsp";
import "./Mailbox.tsp";
import "./MailboxLock.tsp";

// Message Layer
import "./Message.tsp";
import "./MessagePlacementMove.tsp";
import "./JunkRescue.tsp";
import "./Quarantine.tsp";
import "./SyncWarning.tsp";
import "./MessageFlagPush.tsp";

// Envelope Layer (RFC 2822)
import "./Envelope.tsp";
import "./Address.tsp";

// Spam and phishing (RFC 041)
import "./Spam.tsp";
import "./Rescan.tsp";
import "./DomainRegistration.tsp";

// Sender authenticity
import "./SenderSignerStanding.tsp";

// Body Structure Layer (MIME)
import "./BodyPart.tsp";
import "./BodyStructureRefetch.tsp";

// Search
import "./MessageSearchText.tsp";

// Storage Layer
import "./Storage.tsp";

// Thread Layer
import "./ThreadMessage.tsp";

// Outbox Layer (SMTP)
import "./OutboxMessage.tsp";
import "./OutboxDraftKey.tsp";
import "./OutboxAttachment.tsp";
import "./OutboxSchedulingPart.tsp";

// Export
import "./AccountExportRequest.tsp";

// Configuration import (#1021)
import "./ConfigImport.tsp";

// Smart Organize back-apply job (RFC 034, #1278)
import "./OrganizeJobRequest.tsp";

// Standalone self-update (RFC 037)
import "./SystemUpdate.tsp";

// Operator deployment classification default (#1676)
import "./ClassificationDefault.tsp";

// Self-host People operations (#1519)
import "./Person.tsp";

// Calendar Layer (iCalendar RFC 5545, CalDAV RFC 4791, issue #15)
import "./CalendarCollection.tsp";
import "./CalendarObject.tsp";
import "./CalendarChange.tsp";
import "./CalendarEventIndex.tsp";
import "./CalendarTask.tsp";
import "./UserSettings.tsp";
import "./ClassifierStats.tsp";
import "./CalendarFeedToken.tsp";
import "./CalendarApi.tsp";

// Mail-derived calendar suggestions (issue #1033 stage 0.3)
import "./CalendarSuggestion.tsp";

// Smart Organize (RFC 030, RFC 034)
import "./Label.tsp";
import "./MessageLabel.tsp";
import "./LabelMailbox.tsp";
import "./Filter.tsp";

// Apps connected through the MCP connector
import "./ConnectedApp.tsp";

// Sidebar read (labels and folders with their unread counts)
import "./Sidebar.tsp";
