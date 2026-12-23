interface CalendarJobEventBase {
	accountId: string;
	accountConfigId: string;
	eventId: string;
	timestamp: number;
}

/**
 * Brings the changes at the provider in. Without a `calendarId` the job reads
 * the account's list of calendars and queues one job for each of them. It
 * rides the queue of the mailbox sync.
 */
export interface SyncCalendarEvent extends CalendarJobEventBase {
	type: "SYNC_CALENDAR";
	calendarId?: string;
}

/**
 * Sends one open change to the provider. It carries only ids: the job
 * reads the `CalendarChange` row when it runs, so a later edit or a long
 * wait in the queue can't send an old version. It rides the queue of the moves.
 */
export interface PushCalendarChangeEvent extends CalendarJobEventBase {
	type: "PUSH_CALENDAR_CHANGE";
	calendarObjectId: string;
	/**
	 * The change this job was queued for. The job does nothing when the open
	 * change has another one by then, so a job for an older edit can't use up
	 * the tries of a newer one.
	 */
	changeId: string;
}
