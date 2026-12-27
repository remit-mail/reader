import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	MCP_ACCOUNT_SCOPE,
	MCP_ACTIONS_SCOPE,
	MCP_CALENDAR_SCOPE,
	MCP_RULES_SCOPE,
} from "@remit/auth-service/scopes";
import type { MailboxItem } from "@remit/data-ports";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	AccountService,
	CalendarChangeKind,
	CalendarChangeState,
	CalendarColor,
	MailboxSpecialUse,
} from "@remit/domain-enums";
import { processMailboxManagement } from "@remit/imap-worker/mailbox-management";
import { processEvent, type WorkerEvent } from "@remit/imap-worker/process";
import {
	openStore,
	type SeededMessage,
	type World,
} from "@remit/imap-worker/test-helpers/test-world";
import { MessageMoveService } from "@remit/mailbox-service";
import { silentLog } from "@remit/mailbox-service/test-helpers/test-store";
import type { McpDeps } from "./deps.js";
import { createMcpHandler } from "./server.js";
import { callTool } from "./test-call-tool.js";
import { testApi } from "./test-rule-deps.js";

const ORIGIN = "https://mail.example.com";

type Answer = Record<string, unknown>;

let store: Awaited<ReturnType<typeof openStore>>;
let userId: string;
let mine: World;
let inbox: MailboxItem;
let work: MailboxItem;
let trash: MailboxItem;
let deps: McpDeps;
let handled: number;
let users = 0;

before(async () => {
	store = await openStore();
});

after(() => store.close());

beforeEach(async () => {
	users += 1;
	userId = `erase-user-${users}`;
	mine = await store.world(deriveAccountConfigId(userId));
	inbox = await mine.folder("INBOX");
	work = await mine.folder("Work");
	trash = await mine.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
	handled = 0;
	const { client, queue } = mine;
	deps = {
		apiConfig: { publicOrigin: ORIGIN, providers: async () => [] } as never,
		apiClient: testApi(client),
		client: {
			...client,
			messageMove: new MessageMoveService({
				messageService: client.message,
				mailboxService: client.mailbox,
				mailboxSpecialUseService: client.mailboxSpecialUse,
				threadMessageService: client.threadMessage,
				addressService: client.address,
				queue: queue.fifo,
				moveSettleTimeoutMs: 0,
			}),
		},
		logger: silentLog,
		operatorClient: () => undefined as never,
		folders: { settleTimeoutMs: 100, pollIntervalMs: 10, sleep },
		moves: { budgetMs: 100, pollIntervalMs: 10, sleep, now: Date.now },
	};
});

/** Runs the queued changes against the mail server, as the worker does. */
const runWorker = async (): Promise<void> => {
	const events = mine.queued().slice(handled);
	handled += events.length;
	for (const event of events) {
		if (String(event.type).startsWith("MAILBOX_")) {
			await processMailboxManagement(
				event as unknown as Parameters<typeof processMailboxManagement>[0],
				mine.ctx(),
				1,
				async () => 3,
			);
		} else {
			await processEvent(
				event as unknown as WorkerEvent,
				mine.ctx(),
				1,
				async () => 3,
			);
		}
	}
};

const SCOPES = [
	MCP_RULES_SCOPE,
	MCP_ACTIONS_SCOPE,
	MCP_ACCOUNT_SCOPE,
	MCP_CALENDAR_SCOPE,
];
const WITHOUT_CALENDARS = [MCP_ACCOUNT_SCOPE];

const call = (name: string, args: Record<string, unknown>, scopes = SCOPES) =>
	callTool(createMcpHandler({ userId, scopes }, deps, false), name, args);

const answer = async (
	name: string,
	args: Record<string, unknown>,
	scopes = SCOPES,
): Promise<Answer> => {
	const result = await call(name, args, scopes);
	assert.notEqual(result.isError, true, result.content[0]?.text);
	return JSON.parse(result.content[0].text) as Answer;
};

const onServer = (path: string, message: SeededMessage): number =>
	mine.imap.uids(path, message.messageIdHeader).length;

const linkTo = async (
	message: SeededMessage,
	list = "inbox",
): Promise<string> => {
	const row = await mine.client.threadMessage.getByMessageId(
		mine.account.accountConfigId,
		message.messageId,
	);
	return `${ORIGIN}/mail/${list}/${row.threadId}/${message.messageId}`;
};

const linksIn = ({ messages }: Answer): string[] =>
	(messages as { link: string }[]).map(({ link }) => link).sort();

describe("empty_trash", () => {
	const emptyTrash = (confirmation?: unknown) =>
		answer("empty_trash", {
			accountId: mine.account.accountId,
			...(confirmation ? { confirmation } : {}),
		});

	it("erases nothing on the first call and names the number, then erases on the confirmation", async () => {
		await mine.message(trash);
		await mine.message(trash);
		const kept = await mine.message(inbox);

		const asked = await emptyTrash();
		await runWorker();

		assert.equal(asked.erased, 0);
		assert.equal(
			asked.question,
			"Empty Trash? 2 messages in “Trash” of person@example.com are erased from the mail server and cannot be restored.",
		);
		assert.equal(mine.imap.uids("Trash").length, 2);

		const erased = await emptyTrash(asked.confirmation);
		await runWorker();

		assert.equal(erased.erased, 2);
		assert.deepEqual(mine.imap.uids("Trash"), []);
		assert.equal(onServer("INBOX", kept), 1);
		assert.equal((await emptyTrash(asked.confirmation)).erased, 0);
	});

	it("asks again when Trash holds as many messages, but others", async () => {
		const restored = await mine.message(trash);
		const asked = await emptyTrash();
		await answer("move_messages", {
			messageIds: [restored.messageId],
			mailboxId: inbox.mailboxId,
		});
		const other = await mine.message(trash);

		const askedAgain = await emptyTrash(asked.confirmation);
		await runWorker();

		assert.equal(askedAgain.erased, 0);
		assert.match(String(askedAgain.question), /1 message in “Trash”/);
		assert.notEqual(askedAgain.confirmation, asked.confirmation);
		assert.equal(onServer("Trash", other), 1);
		assert.equal(onServer("INBOX", restored), 1);
	});

	it("leaves a message that reaches Trash after the user agreed", async () => {
		await mine.message(trash);
		const asked = await emptyTrash();
		const onItsWay = await mine.message(inbox);
		await answer("trash_messages", { messageIds: [onItsWay.messageId] });

		const erased = await emptyTrash(asked.confirmation);
		const late = await mine.message(trash);
		await runWorker();

		assert.equal(erased.erased, 1);
		assert.equal(erased.stillArriving, 1);
		assert.equal(mine.imap.uids("Trash").length, 2);
		assert.equal(onServer("Trash", onItsWay), 1);
		assert.equal(onServer("Trash", late), 1);
	});

	it("refuses the account of somebody else", async () => {
		const theirs = await store.world();
		const theirTrash = await theirs.folder("Trash", {
			specialUse: MailboxSpecialUse.Trash,
		});
		await theirs.message(theirTrash);

		const result = await call("empty_trash", {
			accountId: theirs.account.accountId,
		});

		assert.equal(result.isError, true);
		assert.doesNotMatch(result.content[0].text, /1 message/);
	});
});

describe("erase_messages", () => {
	it("asks first, takes only mail in Trash, and erases what was confirmed", async () => {
		const chosen = await mine.message(trash);
		const other = await mine.message(trash);
		const listed = await mine.message(inbox);
		const messageIds = [chosen.messageId, listed.messageId];
		const link = await linkTo(chosen, trash.mailboxId);

		const asked = await answer("erase_messages", { messageIds });

		assert.equal(asked.erased, 0);
		assert.match(String(asked.question), /1 message in “Trash” .* is erased/);
		assert.deepEqual(asked.messages, [
			{ messageId: chosen.messageId, link, subject: "test" },
		]);
		assert.deepEqual(asked.leftAlone, [listed.messageId]);

		const erased = await answer("erase_messages", {
			messageIds,
			confirmation: asked.confirmation,
		});
		await runWorker();

		assert.equal(erased.erased, 1);
		assert.deepEqual(erased.messages, [{ messageId: chosen.messageId, link }]);
		assert.equal(onServer("Trash", chosen), 0);
		assert.equal(onServer("Trash", other), 1);
		assert.equal(onServer("INBOX", listed), 1);
	});

	it("asks again when the confirmation was for other messages", async () => {
		const first = await mine.message(trash);
		const second = await mine.message(trash);
		const asked = await answer("erase_messages", {
			messageIds: [first.messageId],
		});

		const askedAgain = await answer("erase_messages", {
			messageIds: [second.messageId],
			confirmation: asked.confirmation,
		});
		await runWorker();

		assert.equal(askedAgain.erased, 0);
		assert.match(String(askedAgain.message), /was for other messages/);
		assert.equal(mine.imap.uids("Trash").length, 2);
	});
});

/** Connects a calendar, and makes an open change of one of its events. */
const connect = async () => {
	const { calendarStore, account } = mine.client;
	const { accountConfigId, accountId } = mine.account;
	await account.update(accountId, {
		syncedServices: [AccountService.Mail, AccountService.Calendar],
	});
	await calendarStore.commit([
		{
			kind: "ConnectCalendar",
			calendar: {
				accountConfigId,
				accountId,
				remoteCalendarId: "harbour",
				displayName: "Harbour",
				color: CalendarColor.Cal2,
				timezone: "Europe/Amsterdam",
				readOnly: false,
				subscriptionEnabled: true,
			},
		},
	]);
	const calendars = () =>
		calendarStore.repos.calendarCollection.listByAccountConfig(accountConfigId);
	const [{ calendarId }] = await calendars();
	const changeOne = (title: string, calendarObjectId: string = randomUUID()) =>
		calendarStore.commit([
			{
				kind: "PutChange",
				change: {
					calendarObjectId,
					calendarId,
					resourceName: "event",
					accountConfigId,
					recurrenceId: "",
					changeId: randomUUID(),
					kind: CalendarChangeKind.Put,
					state: CalendarChangeState.Pending,
					baseIcalData: "",
					icalData: [
						"BEGIN:VCALENDAR",
						"VERSION:2.0",
						"PRODID:-//Example//Test//EN",
						"BEGIN:VEVENT",
						`UID:${calendarObjectId}`,
						"DTSTAMP:20260801T090000Z",
						"DTSTART:20260901T090000Z",
						`SUMMARY:${title}`,
						"END:VEVENT",
						"END:VCALENDAR",
						"",
					].join("\r\n"),
					reason: "",
				},
			},
		]);
	const settle = (calendarObjectId: string) =>
		calendarStore.commit([
			{ kind: "DeleteChange", accountConfigId, calendarObjectId },
		]);
	return { calendars, changeOne, settle };
};

const titlesIn = ({ calendarChanges }: Answer): string[] =>
	(calendarChanges as { title: string }[]).map(({ title }) => title).sort();

const FOR_OTHERS = /was for other calendar changes than the ones open now/;

for (const tool of ["delete_account", "disconnect_sign_in"]) {
	it(`${tool} removes nothing without the calendar permission while changes are open`, async () => {
		const { accountId } = mine.account;
		const { calendars, changeOne, settle } = await connect();
		const event = randomUUID();
		await changeOne("Dentist", event);
		const { confirmation } = await answer(tool, { accountId });

		for (const agreed of [{}, { confirmation }]) {
			const args = { accountId, ...agreed };
			const result = await call(tool, args, WITHOUT_CALENDARS);
			assert.equal(result.isError, true);
			assert.match(result.content[0].text, /lacks the permission calendar/);
			assert.doesNotMatch(result.content[0].text, /Dentist/);
		}
		assert.equal((await calendars()).length, 1);

		await settle(event);
		const asked = await answer(tool, { accountId }, WITHOUT_CALENDARS);
		await answer(
			tool,
			{ accountId, confirmation: asked.confirmation },
			WITHOUT_CALENDARS,
		);
		assert.deepEqual(await calendars(), []);
	});
}

describe("delete_account", () => {
	it("removes nothing until the user agreed, also when the address is given at once", async () => {
		const { accountId, email } = mine.account;
		const isRemoved = async () =>
			(await mine.client.account.get(accountId)).deletedAt !== undefined;

		for (const guess of [{}, { confirmation: email }]) {
			const asked = await answer("delete_account", { accountId, ...guess });
			assert.match(String(asked.question), new RegExp(`Remove ${email} `));
			assert.doesNotMatch(JSON.stringify(asked), /calendar change/);
			assert.equal(await isRemoved(), false);
		}

		const { confirmation } = await answer("delete_account", { accountId });
		await answer("delete_account", { accountId, confirmation });
		assert.equal(await isRemoved(), true);
	});

	it("asks again when one open change was sent and another was made since", async () => {
		const { accountId } = mine.account;
		const { calendars, changeOne, settle } = await connect();
		const event = randomUUID();
		await changeOne("Dentist", event);
		const asked = await answer("delete_account", { accountId });
		assert.match(String(asked.question), / 1 calendar change of it /);
		assert.deepEqual(asked.calendarChanges, [
			{ title: "Dentist", start: "2026-09-01T09:00:00+00:00" },
		]);
		await settle(event);
		await changeOne("Boat trip");

		const { confirmation } = asked;
		const again = await answer("delete_account", { accountId, confirmation });
		assert.match(String(again.question), / 1 calendar change of it /);
		assert.deepEqual(titlesIn(again), ["Boat trip"]);
		assert.match(String(again.message), FOR_OTHERS);
		assert.notEqual(again.confirmation, confirmation);
		assert.equal((await calendars()).length, 1);

		await answer("delete_account", {
			accountId,
			confirmation: again.confirmation,
		});
		assert.deepEqual(await calendars(), []);
	});

	it("refuses the account of somebody else, and doesn't say its address", async () => {
		const theirs = await store.world();

		const result = await call("delete_account", {
			accountId: theirs.account.accountId,
		});

		assert.equal(result.isError, true);
		assert.doesNotMatch(result.content[0].text, /@/);
	});
});

describe("disconnect_sign_in", () => {
	it("removes nothing until the user agreed to losing the changes there are", async () => {
		const { accountId } = mine.account;
		const { changeOne, calendars } = await connect();

		await changeOne("Dentist");
		const asked = await answer("disconnect_sign_in", { accountId });
		assert.match(String(asked.question), / 1 calendar change of it /);
		assert.deepEqual(titlesIn(asked), ["Dentist"]);
		const event = randomUUID();
		await changeOne("Boat trip", event);
		const { confirmation } = asked;
		const again = await answer("disconnect_sign_in", {
			accountId,
			confirmation,
		});
		assert.match(String(again.question), / 2 calendar changes of it /);
		assert.match(String(again.message), FOR_OTHERS);
		await changeOne("Long boat trip", event);
		const edited = await answer("disconnect_sign_in", {
			accountId,
			confirmation: again.confirmation,
		});
		assert.match(String(edited.question), / 2 calendar changes of it /);
		assert.deepEqual(titlesIn(edited), ["Dentist", "Long boat trip"]);
		assert.equal((await calendars()).length, 1);

		await answer("disconnect_sign_in", {
			accountId,
			confirmation: edited.confirmation,
		});
		assert.deepEqual(await calendars(), []);
	});
});

describe("undo_move", () => {
	it("puts messages of several folders back from a label in one call, and takes the label off", async () => {
		mine.queue.answer(async () => {
			if (String(mine.queued().at(-1)?.type).startsWith("MAILBOX_")) {
				await runWorker();
			}
			return {};
		});
		const { labelId } = await answer("create_label", { name: "Receipts" });
		const first = await mine.message(inbox);
		const second = await mine.message(work);
		await mine.client.messageLabel.apply({
			accountConfigId: mine.account.accountConfigId,
			messageId: second.messageId,
			labelId: String(labelId),
		});

		const moved = await answer("move_messages", {
			messageIds: [first.messageId, second.messageId],
			labelId,
		});
		await runWorker();

		assert.deepEqual(mine.imap.uids("INBOX"), []);
		const links = [await linkTo(first), await linkTo(second)].sort();
		assert.deepEqual(linksIn(moved), links);

		const undone = await answer("undo_move", { undo: moved.undo });
		await runWorker();

		assert.equal(undone.movedBack, 2);
		assert.deepEqual(linksIn(undone), links);
		assert.equal(onServer("INBOX", first), 1);
		assert.equal(onServer("Work", second), 1);
		const labelsOf = async ({ messageId }: SeededMessage) =>
			(await mine.client.messageLabel.listByMessageId(messageId)).map(
				(row) => row.labelId,
			);
		assert.deepEqual(await labelsOf(first), []);
		assert.deepEqual(await labelsOf(second), [labelId], "it had the label");
	});

	it("takes a message out of Trash again, and leaves one that moved since", async () => {
		const back = await mine.message(inbox);
		const movedSince = await mine.message(inbox);
		const trashed = await answer("trash_messages", {
			messageIds: [back.messageId, movedSince.messageId],
		});
		await runWorker();
		assert.ok(linksIn(trashed).includes(await linkTo(back, trash.mailboxId)));
		await answer("move_messages", {
			messageIds: [movedSince.messageId],
			mailboxId: work.mailboxId,
		});
		await runWorker();

		const undone = await answer("undo_move", { undo: trashed.undo });
		await runWorker();

		assert.equal(undone.movedBack, 1);
		assert.deepEqual(undone.notMoved, [movedSince.messageId]);
		assert.equal(onServer("INBOX", back), 1);
		assert.equal(onServer("Work", movedSince), 1);
	});

	it("puts back what it can, and asks to call again only for a move that has not settled", async () => {
		const settled = await mine.message(inbox);
		const orphan = await mine.message(work);
		const { undo } = await answer("trash_messages", {
			messageIds: [settled.messageId, orphan.messageId],
		});
		await runWorker();
		await mine.client.mailbox.delete(mine.account.accountId, work.mailboxId);
		const early = await mine.message(inbox);
		const later = await answer("trash_messages", {
			messageIds: [early.messageId],
		});

		const undone = await answer("undo_move", {
			undo: [...(undo as unknown[]), ...(later.undo as unknown[])],
		});

		assert.equal(undone.movedBack, 1);
		const reasons = new Map(
			(undone.unfinished as { messageIds: string[]; reason: string }[]).map(
				({ messageIds, reason }) => [messageIds[0], reason],
			),
		);
		assert.match(reasons.get(early.messageId) ?? "", /Call undo_move again/);
		assert.match(reasons.get(orphan.messageId) ?? "", /no longer exists/);
		assert.doesNotMatch(reasons.get(orphan.messageId) ?? "", /again/);
	});

	it("refuses two undos of one message in one call, and works one by one", async () => {
		const message = await mine.message(inbox);
		const moveTo = async ({ mailboxId }: MailboxItem) => {
			const { undo } = await answer("move_messages", {
				messageIds: [message.messageId],
				mailboxId,
			});
			await runWorker();
			return undo as unknown[];
		};
		const first = await moveTo(work);
		const second = await moveTo(trash);

		const both = await call("undo_move", { undo: [...second, ...first] });
		await runWorker();

		assert.equal(both.isError, true);
		assert.match(both.content[0].text, /the newest first/);
		assert.equal(onServer("Trash", message), 1);
		for (const undo of [second, first]) {
			await answer("undo_move", { undo });
			await runWorker();
		}
		assert.equal(onServer("INBOX", message), 1);
	});

	it("names what is back when other steps fail, logs each failure, and finishes on a second call", async () => {
		const archive = await mine.folder("Archive");
		const messages = [
			await mine.message(inbox),
			await mine.message(work),
			await mine.message(archive),
		];
		const { undo } = await answer("trash_messages", {
			messageIds: messages.map(({ messageId }) => messageId),
		});
		await runWorker();
		const logged: unknown[] = [];
		deps.logger = {
			...silentLog,
			error: (fields: unknown) => logged.push(fields),
		} as never;
		let sends = 0;
		mine.queue.answer(async () => {
			sends += 1;
			if (sends > 1) throw new Error("The queue is down");
			return {};
		});

		const undone = await answer("undo_move", { undo });

		assert.equal(undone.movedBack, 1);
		const unfinished = undone.unfinished as {
			messageIds: string[];
			reason: string;
		}[];
		assert.deepEqual(
			[
				...(undone.messages as { messageId: string }[]).map(
					({ messageId }) => messageId,
				),
				...unfinished.flatMap(({ messageIds }) => messageIds),
			].sort(),
			messages.map(({ messageId }) => messageId).sort(),
		);
		for (const { reason } of unfinished) {
			assert.match(reason, /The queue is down.*Call undo_move again/);
		}
		assert.equal(logged.length, 2);

		mine.queue.answer(async () => ({}));
		await runWorker();
		assert.equal((await answer("undo_move", { undo })).movedBack, 3);
		await runWorker();
		assert.deepEqual(
			["INBOX", "Work", "Archive"].map((path, index) =>
				onServer(path, messages[index] as SeededMessage),
			),
			[1, 1, 1],
		);
	});

	it("says that calling again finishes a folder that stopped halfway", async () => {
		const messages = [await mine.message(inbox), await mine.message(inbox)];
		const messageIds = messages.map(({ messageId }) => messageId);
		const failFromSecondSend = () => {
			let sends = 0;
			mine.queue.answer(async () => {
				sends += 1;
				if (sends > 1) throw new Error("The queue is down");
				return {};
			});
		};
		const { undo } = await answer("trash_messages", { messageIds });
		await runWorker();
		failFromSecondSend();

		const undone = await answer("undo_move", { undo });

		const [back] = undone.messages as { messageId: string }[];
		const rest = messageIds.filter((id) => id !== back?.messageId);
		assert.equal(undone.movedBack, 1);
		assert.equal(undone.notMoved, undefined);
		assert.deepEqual(undone.unfinished, [
			{
				messageIds: rest,
				reason:
					"Not everything was done: The queue is down. Call undo_move again with the same undo to finish it.",
			},
		]);

		mine.queue.answer(async () => ({}));
		await runWorker();
		assert.equal((await answer("undo_move", { undo })).movedBack, 2);
		await runWorker();
		assert.equal(mine.imap.uids("INBOX").length, 2);

		failFromSecondSend();
		const moved = await answer("move_messages", {
			messageIds,
			mailboxId: work.mailboxId,
		});
		assert.equal(moved.moved, 1);
		assert.equal((moved.notMoved as string[]).length, 1);
		assert.equal(moved.stopped, "Not everything was done: The queue is down");
	});

	it("changes nothing while the mail server still works on the move, and works after it", async () => {
		const message = await mine.message(inbox);
		const { undo } = await answer("trash_messages", {
			messageIds: [message.messageId],
		});

		const early = await call("undo_move", { undo });

		assert.equal(early.isError, true);
		assert.match(
			early.content[0].text,
			/nothing was changed\. Call undo_move again/,
		);
		await runWorker();
		assert.equal(onServer("Trash", message), 1);
		assert.equal((await answer("undo_move", { undo })).movedBack, 1);
		await runWorker();
		assert.equal(onServer("INBOX", message), 1);
	});
});

describe("update_flags", () => {
	it("answers with the id and link of each message", async () => {
		const message = await mine.message(inbox);

		const changed = await answer("update_flags", {
			messageIds: [message.messageId],
			isRead: true,
		});

		assert.deepEqual(changed.messages, [
			{ messageId: message.messageId, link: await linkTo(message) },
		]);
	});
});
