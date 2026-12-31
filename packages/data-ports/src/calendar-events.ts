interface CalendarJobEventBase {
	accountId: string;
	accountConfigId: string;
	eventId: string;
	timestamp: number;
}

/**
 * Brings the changes at the provider in. Without a `calendarId` the job reads
 * the account's list of calendars and queues one job for each of them.
 */
export interface SyncCalendarEvent extends CalendarJobEventBase {
	type: "SYNC_CALENDAR";
	calendarId?: string;
	/** The provider's id of the request whose report started this. */
	watchId?: string;
	/** The provider only warned that its reports end, so this reads nothing. */
	onlyRenews?: boolean;
}

/**
 * Sends one open change to the provider. It carries only ids: the job
 * reads the `CalendarChange` row when it runs, so a later edit or a long
 * wait in the queue can't send an old version. An edit whose job couldn't be
 * queued is taken back, so a job can also find no change at all.
 */
export interface PushCalendarChangeEvent extends CalendarJobEventBase {
	type: "PUSH_CALENDAR_CHANGE";
	calendarObjectId: string;
	/**
	 * The change this job was queued for. The job also sends a newer one, which
	 * may have no job of its own. But when the provider can't be reached, only the
	 * last delivery for the change that is open then puts it back.
	 */
	changeId: string;
}

/** What goes on the calendar queue. */
export type CalendarJobEvent = SyncCalendarEvent | PushCalendarChangeEvent;
