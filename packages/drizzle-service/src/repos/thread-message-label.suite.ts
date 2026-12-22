import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { CreateThreadMessageInput } from "@remit/data-ports";
import type { SqliteStores } from "../databases.js";
import { SearchIndex } from "../search/thread-message-search.js";
import { LabelMailboxRepo } from "./label-mailbox.js";
import { MessageLabelRepo } from "./message-label.js";
import { DrizzleThreadMessageRepository } from "./thread-message.js";

const ACCOUNT = "acct";
const LABEL = "label";
const FOLDER = "mbx-label";
const INBOX = "mbx-inbox";
const TRASH = "mbx-trash";
const SCOPE = new Set([FOLDER, INBOX]);
const SEARCH = { label: { labelId: LABEL, folderMailboxIds: [FOLDER] } };

type OpenMailStores = () => Promise<
	Pick<SqliteStores, "mail" | "search"> & { close: () => Promise<void> }
>;

export const threadMessageLabelSuite = (open: OpenMailStores): void => {
	describe("thread messages in a label", () => {
		let repo: DrizzleThreadMessageRepository;
		let close: () => Promise<void>;

		before(async () => {
			const opened = await open();
			close = opened.close;
			const { mail, search } = opened;
			repo = new DrizzleThreadMessageRepository(
				mail,
				new SearchIndex(mail.db, search),
			);
			await new LabelMailboxRepo(mail.db).put({
				labelId: LABEL,
				accountId: "account",
				mailboxId: FOLDER,
			});
			const labels = new MessageLabelRepo(mail.db);
			const seed = async (
				name: string,
				sentDate: number,
				{
					applied = false,
					...row
				}: Partial<CreateThreadMessageInput> & { applied?: boolean },
			) => {
				const accountConfigId = row.accountConfigId ?? ACCOUNT;
				await repo.create({
					accountConfigId,
					threadId: `t-${name}`,
					messageId: name,
					mailboxId: INBOX,
					uid: sentDate,
					referenceOrder: 0,
					internalDate: sentDate,
					sentDate,
					isRead: false,
					isDeleted: false,
					hasAttachment: false,
					hasStars: false,
					subject: "note",
					...row,
				});
				if (applied) {
					await labels.apply({
						messageId: name,
						labelId: LABEL,
						accountConfigId,
					});
				}
			};

			await seed("reply", 80, { applied: true, threadId: "t-folder" });
			// One date across a page boundary; their ids sort applied, both, folder.
			await seed("folder", 70, { mailboxId: FOLDER });
			await seed("both", 70, { mailboxId: FOLDER, applied: true });
			await seed("applied", 70, { applied: true });
			await seed("read", 50, { applied: true, isRead: true });
			await seed("unlabelled", 90, {});
			await seed("trashed", 90, { mailboxId: TRASH, applied: true });
			await seed("deleted", 90, { mailboxId: FOLDER, isDeleted: true });
			await seed("foreign", 90, { accountConfigId: "other", applied: true });
		});

		after(async () => {
			await close();
		});

		const count = (search: { unread?: boolean; query?: string }) =>
			repo.countThreadsInScope(
				ACCOUNT,
				{ ...SEARCH, ...search },
				{ mailboxIds: SCOPE, excludeDeleted: true },
			);

		test("a count takes each conversation once, from the folder and the applied mail", async () => {
			assert.equal(await count({}), 4);
			assert.equal(await count({ unread: true }), 3);
		});

		test("a count with search text agrees with the one without", async () => {
			assert.equal(await count({ query: "note" }), 4);
		});

		test("a folder count takes a message once when the label holds it both ways", async () => {
			assert.equal(
				await repo.countByMailbox(ACCOUNT, FOLDER, SEARCH, {
					excludeDeleted: true,
				}),
				2,
			);
		});

		const list = async (
			order: "asc" | "desc",
			limit: number,
			continuationToken?: string,
		) => {
			const page = await repo.listByDate(ACCOUNT, {
				search: SEARCH,
				inboxMailboxIds: SCOPE,
				excludeDeleted: true,
				order,
				limit,
				continuationToken,
			});
			return {
				ids: page.items.map((item) => item.messageId),
				next: page.continuationToken,
			};
		};

		for (const [order, expected] of [
			["desc", [["reply", "applied"], ["both", "folder"], ["read"]]],
			["asc", [["read", "applied"], ["both", "folder"], ["reply"]]],
		] as const) {
			test(`the listing pages through both in ${order} date order`, async () => {
				const first = await list(order, 2);
				const second = await list(order, 2, first.next);
				const third = await list(order, 2, second.next);
				assert.deepEqual([first.ids, second.ids, third.ids], expected);
				assert.equal(third.next, undefined);
			});
		}

		test("a negative limit lists every match", async () => {
			assert.deepEqual(await list("desc", -1), {
				ids: ["reply", "applied", "both", "folder", "read"],
				next: undefined,
			});
		});
	});
};
