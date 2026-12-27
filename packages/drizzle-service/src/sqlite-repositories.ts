import type { SqliteLimits } from "./bound-parameters.js";
import {
	type SqliteDatabases,
	type SqliteStores,
	syncStores,
} from "./databases.js";
import { CalendarCollectionRepo } from "./repos/calendar-collection.js";
import { CalendarEventIndexRepo } from "./repos/calendar-event-index.js";
import { CalendarFeedTokenRepo } from "./repos/calendar-feed-token.js";
import { CalendarObjectRepo } from "./repos/calendar-object.js";
import { DrizzleCalendarStore } from "./repos/calendar-store.js";
import { CalendarSuggestionRepo } from "./repos/calendar-suggestion.js";
import { CalendarTaskRepo } from "./repos/calendar-task.js";
import { DomainRegistrationRepo } from "./repos/domain-registration.js";
import { DrizzleEnvelopeRepository } from "./repos/envelope.js";
import { FilterRepo } from "./repos/filter.js";
import { AccountRepo } from "./repos/i4-account.js";
import { AccountConfigRepo } from "./repos/i4-account-config.js";
import { AccountExportRequestRepo } from "./repos/i4-account-export-request.js";
import { AccountSettingRepo } from "./repos/i4-account-setting.js";
import { AddressRepo } from "./repos/i4-address.js";
import { ConfigImportRepo } from "./repos/i4-config-import.js";
import { MailboxRepo } from "./repos/i4-mailbox.js";
import { MailboxLockRepo } from "./repos/i4-mailbox-lock.js";
import { MailboxSpecialUseRepo } from "./repos/i4-mailbox-special-use.js";
import { MessageFlagPushRepo } from "./repos/i4-message-flag-push.js";
import { MessagePlacementMoveRepo } from "./repos/i4-message-placement-move.js";
import { OrganizeJobRequestRepo } from "./repos/i4-organize-job-request.js";
import { OutboxAttachmentRepo } from "./repos/i4-outbox-attachment.js";
import { OutboxMessageRepo } from "./repos/i4-outbox-message.js";
import { SenderSignerStandingRepo } from "./repos/i4-sender-signer-standing.js";
import { JunkRescueRepo } from "./repos/junk-rescue.js";
import { LabelRepo } from "./repos/label.js";
import { LabelMailboxRepo } from "./repos/label-mailbox.js";
import { DrizzleMessageRepository } from "./repos/message.js";
import { DrizzleMessageFlagRepository } from "./repos/message-flag.js";
import { MessageLabelRepo } from "./repos/message-label.js";
import {
	type MessageObjectStore,
	MessageObjects,
} from "./repos/message-objects.js";
import { OutboxSchedulingPartRepo } from "./repos/outbox-scheduling-part.js";
import { QuarantineRepo } from "./repos/quarantine.js";
import { SyncWarningRepo } from "./repos/sync-warning.js";
import { DrizzleThreadMessageRepository } from "./repos/thread-message.js";
import { SearchIndex } from "./search/thread-message-search.js";

export const composeSqliteRepositories = (
	{ app, mail, search }: SqliteStores,
	objects: MessageObjectStore,
) => {
	const searchIndex = new SearchIndex(mail.db, search);
	const messageObjects = new MessageObjects(mail.db, objects);
	const accountSetting = new AccountSettingRepo(app.db);
	const address = new AddressRepo(mail.db, app.db);
	const message = new DrizzleMessageRepository(
		mail,
		searchIndex,
		messageObjects,
	);
	const mailbox = new MailboxRepo(mail, app.db, message);
	const account = new AccountRepo(app, mailbox);
	const calendarSuggestion = new CalendarSuggestionRepo(mail.db);
	return {
		accountConfig: new AccountConfigRepo(app.db, address),
		account,
		accountSetting,
		address,
		mailbox,
		mailboxSpecialUse: new MailboxSpecialUseRepo(
			mail.db,
			account,
			accountSetting,
		),
		mailboxLock: new MailboxLockRepo(mail.db),
		message,
		messageFlag: new DrizzleMessageFlagRepository(mail.db),
		outboxMessage: new OutboxMessageRepo(
			mail.db,
			mail.batch,
			mail.maxBoundParameters,
			app.db,
		),
		outboxSchedulingPart: new OutboxSchedulingPartRepo(mail.db),
		outboxAttachment: new OutboxAttachmentRepo(mail),
		threadMessage: new DrizzleThreadMessageRepository(mail, searchIndex),
		envelope: new DrizzleEnvelopeRepository(mail),
		accountExportRequest: new AccountExportRequestRepo(app.db),
		configImport: new ConfigImportRepo(app.db),
		quarantine: new QuarantineRepo(mail.db),
		syncWarning: new SyncWarningRepo(mail),
		organizeJobRequest: new OrganizeJobRequestRepo(mail.db, app.db),
		placementMove: new MessagePlacementMoveRepo(mail.db),
		junkRescue: new JunkRescueRepo(mail.db),
		flagPush: new MessageFlagPushRepo(mail.db),
		filter: new FilterRepo(app.db, app.batch),
		label: new LabelRepo(app.db),
		labelMailbox: new LabelMailboxRepo(mail.db),
		messageLabel: new MessageLabelRepo(mail.db),
		senderSignerStanding: new SenderSignerStandingRepo(mail.db),
		domainRegistration: new DomainRegistrationRepo(mail.db),
		calendarCollection: new CalendarCollectionRepo(app.db),
		calendarObject: new CalendarObjectRepo(app.db),
		calendarEventIndex: new CalendarEventIndexRepo(app),
		calendarFeedToken: new CalendarFeedTokenRepo(app.db),
		calendarTask: new CalendarTaskRepo(app.db),
		calendarSuggestion,
		calendarStore: new DrizzleCalendarStore(app, calendarSuggestion),
	};
};

export type SqliteRepositories = ReturnType<typeof composeSqliteRepositories>;

export const createSqliteRepositories = (
	databases: SqliteDatabases,
	limits: SqliteLimits,
	objects: MessageObjectStore,
): SqliteRepositories =>
	composeSqliteRepositories(syncStores(databases, limits), objects);
