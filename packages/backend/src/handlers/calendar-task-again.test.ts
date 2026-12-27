import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type {
	CalendarTaskItem,
	ICalendarTaskRepository,
} from "@remit/data-ports";
import { base36uuid, deriveAccountConfigId } from "@remit/data-ports/id";
import {
	composeSqliteRepositories,
	messageObjectsInMemory,
} from "@remit/drizzle-service";
import { openD1TestStores } from "@remit/drizzle-service/test-d1";
import type { Context } from "openapi-backend";
import type { RemitClient } from "../service/data-client.js";
import type { HandlerContext, OperationHandler } from "../types.js";
import { createCalendarSqliteClient } from "./calendar-sqlite-fixture.js";
import {
	CalendarTaskDetailOperations,
	CalendarTaskOperations,
} from "./calendar-task.js";

/**
 * A person saves a new task, sees an error, and tries again. Whatever happened
 * to the task in between, there is one in the end, with what was sent last.
 */

const PACK = { summary: "Pack", due: "2026-09-02T10:00:00Z" };
const WINDOW = { from: "2026-09-01T00:00:00Z", to: "2026-10-01T00:00:00Z" };

type Answer = CalendarTaskItem & {
	statusCode?: number;
	items: CalendarTaskItem[];
};

const { create, list, update, remove } = {
	create: CalendarTaskOperations.CalendarTaskOperations_createCalendarTask,
	list: CalendarTaskOperations.CalendarTaskOperations_listCalendarTasks,
	update:
		CalendarTaskDetailOperations.CalendarTaskDetailOperations_updateCalendarTask,
	remove:
		CalendarTaskDetailOperations.CalendarTaskDetailOperations_deleteCalendarTask,
};

const OVERTAKEN = { name: "CalendarOvertakenError", statusCode: 409 };

const newTaskId = () => crypto.randomUUID().replaceAll("-", "");

/** The stores of a server of one's own, and the ones on Cloudflare. */
const HOSTS: Record<
	string,
	() => Promise<{ client: RemitClient; close: () => Promise<void> }>
> = {
	SQLite: async () => {
		const { client, cleanup } = await createCalendarSqliteClient();
		return { client, close: async () => cleanup() };
	},
	Cloudflare: async () => {
		const { client, cleanup } = await createCalendarSqliteClient();
		const { stores, close } = await openD1TestStores();
		const repositories = composeSqliteRepositories(
			stores,
			messageObjectsInMemory(),
		);
		return {
			client: { ...client, ...repositories } as unknown as RemitClient,
			close: async () => {
				await close();
				cleanup();
			},
		};
	},
};

for (const [host, open] of Object.entries(HOSTS)) {
	describe(`saving a new task again, on ${host}`, () => {
		let client: RemitClient;
		let close: () => Promise<void>;
		let accountConfigId: string;
		/** Runs once, between what the next write read and the write itself. */
		let meanwhile: (() => Promise<unknown>) | undefined;

		before(async () => {
			({ client, close } = await open());
			const stored = client.calendarTask;
			const halfway = async () => {
				const step = meanwhile;
				meanwhile = undefined;
				await step?.();
			};
			const calendarTask: ICalendarTaskRepository = {
				create: async (...of) => {
					await halfway();
					return stored.create(...of);
				},
				replace: async (...of) => {
					await halfway();
					return stored.replace(...of);
				},
				delete: async (...of) => {
					await halfway();
					return stored.delete(...of);
				},
				find: (...of) => stored.find(...of),
				listByDueRange: (...of) => stored.listByDueRange(...of),
				deleteByCalendar: (...of) => stored.deleteByCalendar(...of),
			};
			client = { ...client, calendarTask };
		});
		after(() => close());

		const ask = async (
			handler: OperationHandler<never>,
			request: Record<string, unknown>,
		): Promise<Answer> =>
			(await (handler as unknown as OperationHandler)(
				{ request } as unknown as Context as never,
				{ client, identity: { accountConfigId } } as unknown as HandlerContext,
			)) as unknown as Answer;

		const save = (body: Record<string, unknown>) =>
			ask(create, { requestBody: { ...PACK, ...body } });
		const at = (task: CalendarTaskItem) => ({
			params: { calendarTaskId: task.calendarTaskId },
			query: { calendarId: task.calendarId },
		});
		const tick = (task: CalendarTaskItem, headers = {}) =>
			ask(update, { ...at(task), headers, requestBody: { completed: true } });
		const drop = (task: CalendarTaskItem, headers = {}) =>
			ask(remove, { ...at(task), headers });
		const held = async () => (await ask(list, { query: WINDOW })).items;
		const only = async () => {
			const tasks = await held();
			assert.equal(tasks.length, 1);
			return tasks[0];
		};
		beforeEach(async () => {
			const sub = base36uuid();
			accountConfigId = deriveAccountConfigId(sub);
			await client.accountConfig.create({ accountConfigId, userId: sub });
		});

		it("makes a task for every save without an id", async () => {
			await save({});
			await save({});
			assert.equal((await held()).length, 2);
		});

		it("leaves one task with what was sent last", async () => {
			const taskId = newTaskId();
			const first = await save({ taskId, description: "Socks" });
			const again = await save({
				taskId,
				summary: "Pack more",
				due: "2026-09-05",
				allDay: true,
			});

			const task = await only();
			assert.equal(again.calendarTaskId, first.calendarTaskId);
			assert.equal(task.icalUid, first.icalUid);
			assert.equal(task.summary, "Pack more");
			assert.equal(task.description, "");
			assert.equal(task.allDay, true);
			assert.match(task.due, /^2026-09-05T/);
		});

		it("keeps a done task done", async () => {
			const taskId = newTaskId();
			await tick(await save({ taskId }));
			await save({ taskId, summary: "Pack more" });
			const task = await only();
			assert.equal(task.summary, "Pack more");
			assert.equal(task.completed, true);
		});

		it("makes a task again that was deleted since", async () => {
			const taskId = newTaskId();
			await drop(await save({ taskId }));
			assert.deepEqual(await held(), []);
			await save({ taskId, summary: "Pack more" });
			assert.equal((await only()).summary, "Pack more");
		});

		it("leaves the task as it was when the calendar is one for events", async () => {
			const taskId = newTaskId();
			const first = await save({ taskId });
			const calendars =
				await client.calendarCollection.listByAccountConfig(accountConfigId);
			const events = calendars.find(
				({ calendarId }) => calendarId !== first.calendarId,
			);
			assert.ok(events);
			const { calendarId } = events;
			const refused = await save({ taskId, summary: "No", calendarId });
			assert.equal(refused.statusCode, 400);
			assert.deepEqual(await only(), first);
		});

		it("keeps the same id of two people apart", async () => {
			const taskId = newTaskId();
			await save({ taskId });
			const one = accountConfigId;
			const sub = base36uuid();
			accountConfigId = deriveAccountConfigId(sub);
			await client.accountConfig.create({ accountConfigId, userId: sub });
			await save({ taskId, summary: "Somebody else" });
			assert.equal((await only()).summary, "Somebody else");
			accountConfigId = one;
			assert.equal((await only()).summary, "Pack");
		});

		it("makes one task of two first saves at once", async () => {
			const taskId = newTaskId();
			const saves = ["A", "B"].map((summary) => save({ taskId, summary }));
			const summaries = (await Promise.all(saves)).map((task) => task.summary);
			assert.deepEqual(summaries, ["A", "B"]);
			await only();
		});

		it("keeps the task that another first save made meanwhile", async () => {
			const taskId = newTaskId();
			meanwhile = async () => tick(await save({ taskId, summary: "Second" }));
			await save({ taskId, summary: "First" });
			const task = await only();
			assert.equal(task.summary, "First");
			assert.equal(task.completed, true);
		});

		it("keeps a tick that comes in during a save", async () => {
			const taskId = newTaskId();
			const first = await save({ taskId });
			meanwhile = () => tick(first);
			await save({ taskId, summary: "Pack more" });
			const task = await only();
			assert.equal(task.summary, "Pack more");
			assert.equal(task.completed, true);
		});

		it("keeps a save that comes in during a tick", async () => {
			const taskId = newTaskId();
			const first = await save({ taskId });
			meanwhile = () => save({ taskId, summary: "Pack more" });
			await tick(first);
			const task = await only();
			assert.equal(task.summary, "Pack more");
			assert.equal(task.completed, true);
		});

		it("makes the task again when it is deleted during a save", async () => {
			const taskId = newTaskId();
			const first = await save({ taskId });
			meanwhile = () => drop(first);
			await save({ taskId, summary: "Pack more" });
			assert.equal((await only()).summary, "Pack more");
		});

		it("saves nothing when a second write comes in between, and all of it when sent again", async () => {
			const taskId = newTaskId();
			meanwhile = async () => {
				const second = await save({ taskId, summary: "Second" });
				meanwhile = () => tick(second);
			};
			await assert.rejects(save({ taskId, summary: "First" }), OVERTAKEN);
			const task = await only();
			assert.equal(task.summary, "Second");
			assert.equal(task.completed, true);

			await save({ taskId, summary: "First" });
			const again = await only();
			assert.equal(again.summary, "First");
			assert.equal(again.completed, true);
		});

		for (const [write, isLeft] of [
			["tick", true],
			["delete", false],
		] as const)
			it(`answers 409 to a ${write} between two saves, and does it when asked again`, async () => {
				const taskId = newTaskId();
				const first = await save({ taskId });
				const ask = () => (write === "tick" ? tick(first) : drop(first));
				meanwhile = async () => {
					await save({ taskId, summary: "Second" });
					meanwhile = () => save({ taskId, summary: "Third" });
				};
				await assert.rejects(ask(), OVERTAKEN);
				const task = await only();
				assert.equal(task.summary, "Third");
				assert.equal(task.completed, false);

				await ask();
				assert.deepEqual(
					(await held()).map(({ summary, completed }) => [summary, completed]),
					isLeft ? [["Third", true]] : [],
				);
			});

		it("refuses a delete of a version that a save replaced meanwhile", async () => {
			const taskId = newTaskId();
			const first = await save({ taskId });
			meanwhile = () => save({ taskId, summary: "Pack more" });
			const refused = await drop(first, { "If-Match": first.etag });
			assert.equal(refused.statusCode, 412);
			assert.equal((await only()).summary, "Pack more");
		});

		it("brings no deleted task back with a tick", async () => {
			const first = await save({});
			meanwhile = () => drop(first);
			assert.equal((await tick(first)).statusCode, 404);
			assert.deepEqual(await held(), []);
		});
	});
}
