import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { handlers } from "@remit/backend/handlers";
import { type ApiConfig, serveApi } from "@remit/backend/serve";
import { MailboxSpecialUse } from "@remit/domain-enums";
import { openStore, type SeededMessage } from "../test-helpers/test-world.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

const arrange = async (count = 2) => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const trash = await w.folder("Trash", {
		specialUse: MailboxSpecialUse.Trash,
	});
	const trashed: SeededMessage[] = [];
	for (let i = 0; i < count; i += 1) trashed.push(await w.message(trash));
	return { w, inbox, trash, trashed };
};

type Arranged = Awaited<ReturnType<typeof arrange>>;

describe("Empty Trash with the question first, as the app asks it", () => {
	const { handleFetch } = serveApi({ handlers, publicHandlers: {} });

	const request = async (
		a: Arranged,
		method: string,
		path: string,
	): Promise<{ status: number; body: Record<string, unknown> }> => {
		const { accountId, accountConfigId } = a.w.account;
		const response = await handleFetch(
			new Request(
				`https://mail.example.com/accounts/${accountId}/trash${path}`,
				{ method },
			),
			{
				config: {
					auth: { mode: "GatewayAuthorizer" },
					corsAllowedOrigins: [],
					responseValidation: "Skip",
				} as unknown as ApiConfig,
				client: async () => a.w.client,
				identity: async () => ({
					kind: "user",
					accountConfigId,
					sub: "user-1",
					email: "person@example.com",
				}),
				operator: async () => false,
				peopleDirectory: async () => null,
				connectedApps: async () => null,
			},
			"test",
		);
		return {
			status: response.status,
			body: (await response.json()) as Record<string, unknown>,
		};
	};

	const ask = async (a: Arranged) => {
		const { status, body } = await request(a, "GET", "");
		assert.equal(status, 200);
		return body as {
			messageCount: number;
			arrivingCount: number;
			confirmation: string;
		};
	};

	const agree = (a: Arranged, confirmation: string) =>
		request(
			a,
			"POST",
			`/empty?${new URLSearchParams({ confirmation }).toString()}`,
		);

	it("keeps mail that reaches Trash after the question", async () => {
		const a = await arrange();
		const arriving = await a.w.message(a.inbox);
		await a.w.client.trash.moveToTrash(a.w.account.accountId, [
			arriving.messageId,
		]);
		const { messageCount, arrivingCount, confirmation } = await ask(a);
		assert.deepEqual([messageCount, arrivingCount], [2, 1]);

		const pressed = await agree(a, confirmation);
		const late = await a.w.message(a.trash);
		await a.w.runChanges();

		assert.deepEqual(pressed, { status: 200, body: { deletedCount: 2 } });
		assert.equal(a.w.imap.uids("Trash").length, 2);
		for (const { messageIdHeader } of [late, arriving]) {
			assert.equal(a.w.imap.uids("Trash", messageIdHeader).length, 1);
		}
		assert.equal((await ask(a)).messageCount, 2);
	});

	it("erases nothing and says so when as many other messages are in Trash", async () => {
		const a = await arrange();
		const { confirmation } = await ask(a);
		const [restored] = a.trashed as [SeededMessage];
		await a.w.client.moveMails(a.w.account.accountId, [restored.messageId], {
			to: a.inbox.mailboxId,
		});
		await a.w.message(a.trash);
		const queuedBefore = a.w.queued().length;

		const { status, body } = await agree(a, confirmation);

		assert.deepEqual([status, body.code], [409, "trash_changed"]);
		assert.equal(a.w.queued().length, queuedBefore);
		const again = await ask(a);
		assert.equal(again.messageCount, 2);
		assert.notEqual(again.confirmation, confirmation);
	});

	it("takes the same answer twice while the mail server still erases", async () => {
		const a = await arrange();
		const { confirmation } = await ask(a);

		const first = await agree(a, confirmation);
		const second = await agree(a, confirmation);

		const erasing = { status: 200, body: { deletedCount: 2 } };
		assert.deepEqual([first, second], [erasing, erasing]);
	});

	it("counts only the mail that came after an erase, and keeps it when the lost answer comes again", async () => {
		const a = await arrange();
		const { confirmation } = await ask(a);
		await agree(a, confirmation);
		const late = await a.w.message(a.trash);

		const { messageCount, confirmation: forLate } = await ask(a);
		const again = await agree(a, confirmation);

		assert.equal(messageCount, 1);
		assert.deepEqual(again, { status: 200, body: { deletedCount: 2 } });
		assert.equal((await ask(a)).confirmation, forLate);
		await a.w.runChanges();
		assert.deepEqual(a.w.imap.uids("Trash"), [late.uid]);
		assert.deepEqual((await agree(a, confirmation)).status, 409);

		await agree(a, forLate);
		await a.w.runChanges();
		assert.deepEqual(a.w.imap.uids("Trash"), []);
	});

	it("asks again when the question was about no mail and some came since", async () => {
		const a = await arrange(0);
		const { messageCount, confirmation } = await ask(a);
		await a.w.message(a.trash);

		assert.equal(messageCount, 0);
		assert.equal((await agree(a, confirmation)).status, 409);
	});
});
