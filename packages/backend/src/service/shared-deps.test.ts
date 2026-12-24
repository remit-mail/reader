import assert from "node:assert/strict";
import { it } from "node:test";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { calendarJobsOn } from "./shared-deps.js";

it("sends a read of a calendar where mailboxes sync, in a group apart from the mail, and a change where the moves go", async () => {
	const sync = recordingQueue();
	const messageManagement = recordingQueue();
	const queue = calendarJobsOn({ sync: sync.fifo, messageManagement });
	const job = {
		eventId: "job",
		timestamp: 1_000,
		accountId: "account",
		accountConfigId: "person",
	};
	const list = { ...job, type: "SYNC_CALENDAR" } as const;
	const one = { ...list, calendarId: "team" };
	const change = {
		...job,
		type: "PUSH_CALENDAR_CHANGE",
		calendarObjectId: "event",
		changeId: "change",
	} as const;

	for (const body of [list, one, change]) await queue.send({ body });

	assert.deepEqual(sync.sent, [
		{ body: list, groupId: "calendars:account", deduplicationId: "job" },
		{ body: one, groupId: "team", deduplicationId: "job" },
	]);
	assert.deepEqual(
		messageManagement.sent.map(({ body }) => body),
		[change],
	);
});
