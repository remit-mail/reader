import { exportIdentity } from "../service/export-identity.js";
import type { QueueName } from "../service/queues.js";
import type {
	OperationHandler,
	OperationIds,
	PendingOperationIds,
	PublicOperationHandler,
	PublicOperationIds,
} from "../types.js";
import {
	AccountDetailOperations,
	AccountOpenChangeOperations,
	AccountOperations,
} from "./account.js";
import {
	AccountSignInOperations,
	MicrosoftOAuthOperations,
	OAuthOperations,
	oauthCallback,
} from "./account-oauth.js";
import { AddressDetailOperations, AddressOperations } from "./address.js";
import { CalendarDetailOperations, CalendarOperations } from "./calendar.js";
import { CalendarChangeOperations } from "./calendar-change.js";
import {
	CalendarEventDetailOperations,
	CalendarEventOperations,
	CalendarFreeBusyOperations,
} from "./calendar-event.js";
import {
	CalendarFeedDetailOperations,
	getCalendarFeedIcal,
} from "./calendar-feed.js";
import { receiveCalendarNotification } from "./calendar-notification.js";
import {
	CalendarSuggestionActionOperations,
	CalendarSuggestionOperations,
	MessageCalendarSuggestionOperations,
} from "./calendar-suggestion.js";
import {
	CalendarTaskDetailOperations,
	CalendarTaskOperations,
} from "./calendar-task.js";
import { ClassificationDefaultOperations } from "./classification-default.js";
import { ClassificationStatsOperations } from "./classification-stats.js";
import { configOperations } from "./config.js";
import { ConnectedAppOperations } from "./connected-apps.js";
import { FilterDetailOperations, FilterOperations } from "./filter.js";
import { FolderRoleOperations } from "./folder-role.js";
import {
	LabelDetailOperations,
	LabelOperations,
	UnifiedLabelOperations,
} from "./label.js";
import {
	MailboxDetailOperations,
	MailboxOperations,
	TrashOperations,
} from "./mailbox.js";
import { MeOperations } from "./me.js";
import { MessageBulkOperations, MessageOperations } from "./message.js";
import { OrganizeJobDetailOperations, OrganizeOperations } from "./organize.js";
import {
	OutboxAttachmentOperations,
	OutboxDetailOperations,
	OutboxOperations,
} from "./outbox.js";
import { PeopleOperations } from "./people.js";
import { AccountMessageOperations } from "./rescan.js";
import { SidebarOperations } from "./sidebar.js";
import { SyncOperations } from "./sync.js";
import { SystemOperations } from "./system-update.js";
import { ThreadDetailOperations, ThreadOperations } from "./thread.js";
import { UnifiedThreadOperations } from "./unified-threads.js";
import {
	PersonSettingsOperations,
	UserSettingsOperations,
} from "./user-settings.js";

const ConfigOperations = configOperations(exportIdentity);

export const handlers = {
	...MeOperations,
	...ConfigOperations,
	...SystemOperations,
	...ClassificationDefaultOperations,
	...PersonSettingsOperations,
	...PeopleOperations,
	...ConnectedAppOperations,
	...AccountOperations,
	...AccountDetailOperations,
	...MicrosoftOAuthOperations,
	...OAuthOperations,
	...AccountOpenChangeOperations,
	...AccountSignInOperations,
	...MailboxOperations,
	...MailboxDetailOperations,
	...FolderRoleOperations,
	...FilterOperations,
	...FilterDetailOperations,
	...UnifiedLabelOperations,
	...LabelOperations,
	...LabelDetailOperations,
	...SidebarOperations,
	...OrganizeOperations,
	...OrganizeJobDetailOperations,
	...CalendarOperations,
	...CalendarDetailOperations,
	...CalendarFeedDetailOperations,
	...CalendarEventOperations,
	...CalendarEventDetailOperations,
	...CalendarChangeOperations,
	...CalendarFreeBusyOperations,
	...UserSettingsOperations,
	...ClassificationStatsOperations,
	...CalendarTaskOperations,
	...CalendarTaskDetailOperations,
	...TrashOperations,
	...SyncOperations,
	...ThreadDetailOperations,
	...UnifiedThreadOperations,
	...ThreadOperations,
	...MessageOperations,
	...MessageBulkOperations,
	...AccountMessageOperations,
	...OutboxOperations,
	...OutboxDetailOperations,
	...OutboxAttachmentOperations,
	...AddressOperations,
	...AddressDetailOperations,
	...CalendarSuggestionOperations,
	...MessageCalendarSuggestionOperations,
	...CalendarSuggestionActionOperations,
} satisfies Record<
	Exclude<OperationIds, PublicOperationIds | PendingOperationIds>,
	OperationHandler<OperationIds, QueueName>
>;

export const publicHandlers = {
	MicrosoftOAuthOperations_microsoftOAuthCallback: oauthCallback,
	OAuthOperations_oauthCallback: oauthCallback,
	CalendarNotificationOperations_receiveCalendarNotification:
		receiveCalendarNotification,
	CalendarFeedOperations_getCalendarFeedIcal: getCalendarFeedIcal,
} satisfies Record<
	Exclude<PublicOperationIds, PendingOperationIds>,
	PublicOperationHandler<QueueName>
>;
