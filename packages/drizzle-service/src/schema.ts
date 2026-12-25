// App/dev-facing drizzle schema: every table under a single `*Table` alias,
// the names the repos and `pushSchema` (test-db.ts) consume. Each table appears
// exactly once here — `pushSchema` registers a table's indexes per exported
// binding, so exposing one table under two names creates duplicate index names
// and breaks `apply()`. The committed migrations are generated from the
// per-database lists in schema-sets/, not from this alias list.

import * as entities from "@remit/drizzle-sqlite-schema";

export const calendarTable = entities.calendarCollections;
export const calendarObjectTable = entities.calendarObjects;
export const calendarEventIndexTable = entities.calendarEventIndexes;
export const calendarChangeTable = entities.calendarChanges;
export const calendarFeedTokenTable = entities.calendarFeedTokens;
export const calendarTaskTable = entities.calendarTasks;
export const outboxDraftKeyTable = entities.outboxDraftKeys;
export const outboxSchedulingPartTable = entities.outboxSchedulingParts;
export const calendarSuggestionTable = entities.calendarSuggestions;
export const filterTable = entities.filters;
export const labelTable = entities.labels;
export const messageLabelTable = entities.messageLabels;
export const labelMailboxTable = entities.labelMailboxes;
export const senderSignerStandingTable = entities.senderSignerStandings;
export const domainRegistrationTable = entities.domainRegistrations;
export const junkRescueTable = entities.junkRescues;
export * from "./schema/i4-account-config.js";
export * from "./schema/i4-account-export-request.js";
export * from "./schema/i4-account-setting.js";
export * from "./schema/i4-address.js";
export * from "./schema/i4-config-import.js";
export * from "./schema/i4-mailbox.js";
export * from "./schema/i4-mailbox-lock.js";
export * from "./schema/i4-message-flag-push.js";
export * from "./schema/i4-message-placement-move.js";
export * from "./schema/i4-organize-job-request.js";
export * from "./schema/i4-outbox-attachment.js";
export * from "./schema/i4-outbox-message.js";
export * from "./schema/message-data.js";
export * from "./schema/quarantine.js";
export * from "./schema/sync-warning.js";
export { threadMessageTable } from "./schema/thread-message.js";
