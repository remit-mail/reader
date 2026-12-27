import type { Operations } from "@remit/api-openapi-types";
import type { ConnectedApps } from "@remit/auth-service/connected-apps";
import type { PeopleDirectory } from "@remit/auth-service/people";
import type { Context } from "openapi-backend";
import type { ApiConfig } from "./config/api-config.js";
import type { RemitClient } from "./service/create-remit-client.js";
import type { QueueName } from "./service/queues.js";

type MatchPrefix<
	Prefix extends string,
	S extends string,
> = S extends `${Prefix}${infer _}` ? S : never;

export type OperationIds = keyof Operations;

export type MeOperationIds = MatchPrefix<"MeOperations_", OperationIds>;

export type ConfigOperationIds = MatchPrefix<"ConfigOperations_", OperationIds>;

export type SystemOperationIds = MatchPrefix<"SystemOperations_", OperationIds>;

export type ClassificationDefaultOperationIds = MatchPrefix<
	"ClassificationDefaultOperations_",
	OperationIds
>;

export type PersonSettingsOperationIds = MatchPrefix<
	"PersonSettingsOperations_",
	OperationIds
>;

export type PeopleOperationIds = MatchPrefix<"PeopleOperations_", OperationIds>;

export type ConnectedAppOperationIds = MatchPrefix<
	"ConnectedAppOperations_",
	OperationIds
>;

export type AccountOperationIds = MatchPrefix<
	"AccountOperations_",
	OperationIds
>;

export type AccountDetailOperationIds = MatchPrefix<
	"AccountDetailOperations_",
	OperationIds
>;

export type MailboxOperationIds = MatchPrefix<
	"MailboxOperations_",
	OperationIds
>;

export type MailboxDetailOperationIds = MatchPrefix<
	"MailboxDetailOperations_",
	OperationIds
>;

export type FolderRoleOperationIds = MatchPrefix<
	"FolderRoleOperations_",
	OperationIds
>;

export type FilterOperationIds = MatchPrefix<"FilterOperations_", OperationIds>;

export type FilterDetailOperationIds = MatchPrefix<
	"FilterDetailOperations_",
	OperationIds
>;

export type LabelOperationIds = MatchPrefix<"LabelOperations_", OperationIds>;

export type UnifiedLabelOperationIds = MatchPrefix<
	"UnifiedLabelOperations_",
	OperationIds
>;

export type LabelDetailOperationIds = MatchPrefix<
	"LabelDetailOperations_",
	OperationIds
>;

export type SidebarOperationIds = MatchPrefix<
	"SidebarOperations_",
	OperationIds
>;

export type OrganizeOperationIds = MatchPrefix<
	"OrganizeOperations_",
	OperationIds
>;

export type OrganizeJobDetailOperationIds = MatchPrefix<
	"OrganizeJobDetailOperations_",
	OperationIds
>;

export type SyncOperationIds = MatchPrefix<"SyncOperations_", OperationIds>;

export type ThreadDetailOperationIds = MatchPrefix<
	"ThreadDetailOperations_",
	OperationIds
>;

export type UnifiedThreadOperationIds = MatchPrefix<
	"UnifiedThreadOperations_",
	OperationIds
>;

export type ThreadOperationIds = MatchPrefix<"ThreadOperations_", OperationIds>;

export type MessageOperationIds = MatchPrefix<
	"MessageOperations_",
	OperationIds
>;

export type AccountMessageOperationIds = MatchPrefix<
	"AccountMessageOperations_",
	OperationIds
>;

export type MessageBulkOperationIds = MatchPrefix<
	"MessageBulkOperations_",
	OperationIds
>;

export type CalendarOperationIds = MatchPrefix<
	"CalendarOperations_",
	OperationIds
>;

export type CalendarDetailOperationIds = MatchPrefix<
	"CalendarDetailOperations_",
	OperationIds
>;

/**
 * The feed sub-resource of `/calendars/{calendarId}`, handled beside the
 * collection itself rather than inside it: minting a credential and serving one
 * calendar's settings are different jobs on the same path.
 */
export type CalendarFeedDetailOperationIds =
	| "CalendarDetailOperations_getCalendarFeed"
	| "CalendarDetailOperations_putCalendarFeed"
	| "CalendarDetailOperations_revokeCalendarFeed";

export type CalendarCollectionDetailOperationIds = Exclude<
	CalendarDetailOperationIds,
	CalendarFeedDetailOperationIds
>;

export type CalendarFeedOperationIds = MatchPrefix<
	"CalendarFeedOperations_",
	OperationIds
>;

export type CalendarEventOperationIds = MatchPrefix<
	"CalendarEventOperations_",
	OperationIds
>;

export type CalendarEventDetailOperationIds = MatchPrefix<
	"CalendarEventDetailOperations_",
	OperationIds
>;

export type CalendarChangeOperationIds = MatchPrefix<
	"CalendarChangeOperations_" | "CalendarEventChangeOperations_",
	OperationIds
>;

export type CalendarFreeBusyOperationIds = MatchPrefix<
	"CalendarFreeBusyOperations_",
	OperationIds
>;

export type TrashOperationIds = MatchPrefix<"TrashOperations_", OperationIds>;

export type OutboxOperationIds = MatchPrefix<"OutboxOperations_", OperationIds>;

export type OutboxDetailOperationIds = MatchPrefix<
	"OutboxDetailOperations_",
	OperationIds
>;

export type OutboxAttachmentOperationIds = MatchPrefix<
	"OutboxAttachmentOperations_",
	OperationIds
>;

export type AddressOperationIds = MatchPrefix<
	"AddressOperations_",
	OperationIds
>;

export type AddressDetailOperationIds = MatchPrefix<
	"AddressDetailOperations_",
	OperationIds
>;

export type MicrosoftOAuthOperationIds = MatchPrefix<
	"MicrosoftOAuthOperations_",
	OperationIds
>;

export type OAuthOperationIds = MatchPrefix<"OAuthOperations_", OperationIds>;

export type ClassificationStatsOperationIds = MatchPrefix<
	"ClassificationStatsOperations_",
	OperationIds
>;

export type UserSettingsOperationIds = MatchPrefix<
	"UserSettingsOperations_",
	OperationIds
>;

export type CalendarTaskOperationIds = MatchPrefix<
	"CalendarTaskOperations_",
	OperationIds
>;

export type CalendarTaskDetailOperationIds = MatchPrefix<
	"CalendarTaskDetailOperations_",
	OperationIds
>;

export type CalendarSuggestionOperationIds = MatchPrefix<
	"CalendarSuggestionOperations_",
	OperationIds
>;

export type MessageCalendarSuggestionOperationIds = MatchPrefix<
	"MessageCalendarSuggestionOperations_",
	OperationIds
>;

export type AccountOpenChangeOperationIds = MatchPrefix<
	"AccountOpenChangeOperations_",
	OperationIds
>;

export type AccountSignInOperationIds = MatchPrefix<
	"AccountSignInOperations_",
	OperationIds
>;

export type CalendarSuggestionActionOperationIds = MatchPrefix<
	"CalendarSuggestionActionOperations_",
	OperationIds
>;

// biome-ignore lint/suspicious/noExplicitAny: handler responses vary by operation
type HandlerResponse = Record<string, any>;

export interface UserIdentity {
	kind: "user";
	accountConfigId: string;
	sub: string;
	email: string;
}

export type HandlerIdentity = { kind: "anonymous" } | UserIdentity;

export interface HandlerContext<K extends QueueName = never> {
	client: RemitClient<K>;
	identity: UserIdentity;
	operator?: boolean;
	peopleDirectory?: PeopleDirectory | null;
	connectedApps?: ConnectedApps | null;
	config: ApiConfig;
}

export interface PublicHandlerContext<K extends QueueName = never> {
	client: RemitClient<K>;
	config: ApiConfig;
}

export type PublicOperationIds =
	| "MicrosoftOAuthOperations_microsoftOAuthCallback"
	| "OAuthOperations_oauthCallback"
	| "CalendarNotificationOperations_receiveCalendarNotification"
	| "CalendarFeedOperations_getCalendarFeedIcal";

/**
 * Operations of the contract that have no handler yet, and answer 501. The
 * handler and the entry here change places in one step (issue #1817).
 */
export type PendingOperationIds = never;

export type OperationHandler<
	_T extends OperationIds = OperationIds,
	K extends QueueName = never,
> = (context: Context, ctx: HandlerContext<K>) => Promise<HandlerResponse>;

export type PublicOperationHandler<K extends QueueName = never> = (
	context: Context,
	ctx: PublicHandlerContext<K>,
) => Promise<HandlerResponse>;
