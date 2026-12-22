import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { CreateThreadMessageInput } from "@remit/data-ports";
import { SearchIndex } from "../search/thread-message-search.js";
import type { OpenTestStores } from "../test-stores.js";
import { MessageLabelRepo } from "./message-label.js";
import { DrizzleThreadMessageRepository } from "./thread-message.js";

const ACCOUNT = "acct";
const LABEL = "label";
const FOLDER = "mbx-label";
const INBOX = "mbx-inbox";
const TRASH = "mbx-trash";
const SCOPE = new Set([FOLDER, INBOX]);
const SEARCH = { label: { labelId: LABEL, folderMailboxIds: [FOLDER] } };

export const threadMessageLabelSuite = (open: OpenTestStores): void => {
	describe("thread messages in a label", () => {
		let repo: DrizzleThreadMessageRepository;
		let close: () => Promise<void>;

		before(async () => {
			const opened = await open();
			close = opened.close;
			const { mail, search } = opened.stores;
			repo = new DrizzleThreadMessageRepository(
				mail,
				new SearchIndex(mail.db, search),
			);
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

			await seed("folder", 80, { mailboxId: FOLDER });
			await seed("applied", 70, { applied: true });
			await seed("both", 60, { mailboxId: FOLDER, applied: true });
			await seed("reply", 50, { applied: true, threadId: "t-folder" });
			await seed("read", 40, { applied: true, isRead: true });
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

		for (const [order, expected] of [
			["desc", ["folder", "applied", "both", "reply", "read"]],
			["asc", ["read", "reply", "both", "applied", "folder"]],
		] as const) {
			test(`the listing pages through both in ${order} date order`, async () => {
				const listed: string[] = [];
				let continuationToken: string | undefined;
				do {
					const page = await repo.listByDate(ACCOUNT, {
						search: SEARCH,
						inboxMailboxIds: SCOPE,
						excludeDeleted: true,
						order,
						limit: 2,
						continuationToken,
					});
					listed.push(...page.items.map((item) => item.messageId));
					continuationToken = page.continuationToken;
				} while (continuationToken);
				assert.deepEqual(listed, expected);
			});
		}
	});
};
