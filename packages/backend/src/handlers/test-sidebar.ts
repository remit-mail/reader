import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type {
	SidebarFolderRow,
	SidebarLabelRow,
} from "@remit/api-openapi-types";
import type { AccountItem, CreateMailboxInput } from "@remit/data-ports";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { encodeToken } from "@remit/data-ports/continuation-token";
import { base36uuid, deriveAccountConfigId } from "@remit/data-ports/id";
import {
	AccountAuthType,
	AccountService,
	ConnectionState,
	MailboxSpecialUse,
	MessageSystemFlag,
} from "@remit/domain-enums";
import type { composeSqliteRepositories } from "@remit/drizzle-service";
import { selectsIssuedDuring } from "@remit/drizzle-service/test-query-plan";
import type { APIGatewayProxyEvent, Context } from "aws-lambda";
import { OpenAPIBackend } from "openapi-backend";
import { OpenAPISpec } from "../api.js";
import { lambdaHandler } from "../api-fixture.js";
import { testApiConfig } from "../config/test-config.js";
import type { RemitClient } from "../service/data-client.js";
import {
	applyMailboxOverrideChanges,
	writeAccountMuted,
} from "./account-overrides.js";

type Repositories = ReturnType<typeof composeSqliteRepositories>;

type SidebarRow = SidebarLabelRow | SidebarFolderRow;
type SidebarPage = { items: SidebarRow[]; continuationToken?: string };

type OpenSidebar = () => Promise<{
	repos: Repositories;
	queryPlan: (statements: string[]) => Promise<string[]>;
	close: () => Promise<void>;
}>;

const NOW = 1_700_000_000_000;
const MUTED = { value: true, setAt: NOW };

// The eleven statements of a page that holds labels and folders, by the index
// each step reads. A step that only walks a bound list or a result is left out.
const PAGE_PLAN = [
	"SEARCH account USING INDEX account_by_account_config_id (account_config_id=?)",
	"SEARCH account_setting USING INDEX account_setting_by_account_config_id (account_config_id=?)",
	"SEARCH label USING INDEX label_primary (account_config_id=?)",
	"SEARCH mailbox USING INDEX mailbox_by_account_full_path (account_id=? AND full_path>?)",
	"SEARCH mailbox USING INDEX mailbox_by_account_full_path (account_id=?)",
	"SEARCH mailbox USING INDEX mailbox_by_account_id (account_id=?)",
	"SEARCH mailbox USING INDEX mailbox_by_account_id (account_id=?)",
	"SEARCH mailbox_special_use_entry USING INDEX mailbox_special_use_entry_by_mailbox_id (mailbox_id=?)",
	"SEARCH mailbox USING INDEX mailbox_by_account_id (account_id=?)",
	"SEARCH label_mailbox USING INDEX label_mailbox_by_label_id (label_id=?)",
	"SEARCH message_label USING INDEX message_label_by_label_id (account_config_id=? AND label_id=?)",
	"SEARCH thread_message USING INDEX thread_message_by_message_id (message_id=?)",
	"SEARCH thread_message USING COVERING INDEX thread_message_unread_by_mailbox (account_config_id=? AND mailbox_id=?)",
	"SEARCH message_placement_move USING INDEX message_placement_move_by_account_id (account_id=?)",
	"SEARCH message USING COVERING INDEX sqlite_autoindex_message_1 (message_id=?)",
	"SEARCH message_flag_push USING INDEX message_flag_push_by_account_id (account_id=?)",
	"SEARCH message USING COVERING INDEX sqlite_autoindex_message_1 (message_id=?)",
];

const byBinary = (left: string, right: string): number =>
	left < right ? -1 : left > right ? 1 : 0;

export const sidebarSuite = (engine: string, open: OpenSidebar): void => {
	describe(`the sidebar read on ${engine}`, () => {
		let repos: Repositories;
		let queryPlan: (statements: string[]) => Promise<string[]>;
		let close: () => Promise<void>;
		let handler: ReturnType<typeof lambdaHandler>;

		before(async () => {
			({ repos, queryPlan, close } = await open());
			handler = lambdaHandler(
				async () => repos as unknown as RemitClient,
				testApiConfig(),
			);
		});

		after(() => close());

		const send = async (
			sub: string,
			path: string,
			query: Record<string, string> = {},
		) => {
			const { statusCode, body } = await handler(
				{
					httpMethod: "GET",
					path,
					body: null,
					queryStringParameters: query,
					headers: {},
					requestContext: {
						authorizer: { claims: { sub, email: "caller@example.com" } },
					},
				} as unknown as APIGatewayProxyEvent,
				{ awsRequestId: "sidebar-test" } as Context,
			);
			return { statusCode, body: JSON.parse(body) };
		};

		const get = async <T>(...request: Parameters<typeof send>): Promise<T> => {
			const { statusCode, body } = await send(...request);
			assert.equal(statusCode, 200);
			return body;
		};

		const sidebar = (sub: string, continuationToken?: string) =>
			get<SidebarPage>(
				sub,
				"/sidebar",
				continuationToken ? { continuationToken } : {},
			);

		const seedAccount = async (
			accountConfigId: string,
		): Promise<AccountItem> => {
			await ensureAccountConfig(repos.accountConfig, accountConfigId);
			const name = `${base36uuid()}@example.com`;
			return repos.account.create({
				accountConfigId,
				username: name,
				email: name,
				authType: AccountAuthType.Password,
				syncedServices: [AccountService.Mail],
				imapHost: "imap.example.com",
				imapPort: 993,
				imapTls: true,
				imapStartTls: false,
				isActive: true,
				connectionState: ConnectionState.Authenticated,
			});
		};

		const seedFolder = async (
			accountId: string,
			fullPath: string,
			fields: Partial<CreateMailboxInput> = {},
		): Promise<string> => {
			const created = await repos.mailbox.create({
				accountId,
				namespaceType: "personal",
				namespacePrefix: "",
				hierarchyDelimiter: "/",
				fullPath,
				uidValidity: 1,
				uidNext: 2,
				highestModseq: "0",
				messageCount: 10,
				unseenCount: 5,
				deletedCount: 0,
				totalSize: 10,
				lastSyncUid: 1,
				highWaterMarkUid: 1,
				lastMessageSyncAt: NOW,
				statusRefused: false,
				...fields,
			});
			if (created.outcome !== "Created") throw new Error(`${fullPath} taken`);
			return created.mailbox.mailboxId;
		};

		const seedMail = async (
			accountConfigId: string,
			mailboxId: string,
			{
				labelId,
				...row
			}: {
				labelId?: string;
				threadId?: string;
				isRead?: boolean;
				isDeleted?: boolean;
			} = {},
		): Promise<string> => {
			const messageId = base36uuid();
			await repos.message.create({
				messageId,
				mailboxId,
				uid: 1,
				sequenceNumber: 1,
				rfc822Size: 1,
				internalDate: 1,
			});
			await repos.threadMessage.create({
				accountConfigId,
				threadId: base36uuid(),
				messageId,
				mailboxId,
				uid: 1,
				referenceOrder: 0,
				internalDate: NOW,
				sentDate: NOW,
				subject: "note",
				isRead: false,
				isDeleted: false,
				hasAttachment: false,
				hasStars: false,
				...row,
			});
			if (labelId) {
				await repos.messageLabel.apply({ messageId, labelId, accountConfigId });
			}
			return messageId;
		};

		const seedLabel = async (
			accountConfigId: string,
			name: string,
		): Promise<string> =>
			(await repos.label.create({ accountConfigId, name })).labelId;

		const isLabel = (row: SidebarRow): row is SidebarLabelRow =>
			row.kind === "Label";

		const threePagesOf = async (sub: string): Promise<SidebarRow[][]> => {
			const first = await sidebar(sub);
			assert.ok(first.continuationToken);
			const second = await sidebar(sub, first.continuationToken);
			assert.ok(second.continuationToken);
			const third = await sidebar(sub, second.continuationToken);
			assert.equal(third.continuationToken, undefined);
			return [first.items, second.items, third.items];
		};

		const placesOf = (rows: SidebarRow[]) =>
			rows.map((row) =>
				isLabel(row) ? row.labelId : `${row.accountId} ${row.fullPath}`,
			);

		test("a label counts what its own list counts", async () => {
			const sub = base36uuid();
			const config = deriveAccountConfigId(sub);
			const [open, muted, deleted] = [
				await seedAccount(config),
				await seedAccount(config),
				await seedAccount(config),
			];
			const [work, later, empty] = [
				await seedLabel(config, "Work"),
				await seedLabel(config, "Later"),
				await seedLabel(config, "Empty"),
			];
			const inbox = await seedFolder(open.accountId, "INBOX");
			const trash = await seedFolder(open.accountId, "Trash", {
				specialUse: [MailboxSpecialUse.Trash],
			});
			const quiet = await seedFolder(open.accountId, "Quiet");
			await applyMailboxOverrideChanges(
				repos.accountSetting,
				config,
				open,
				quiet,
				{
					muted: MUTED,
				},
			);
			await writeAccountMuted(repos.accountSetting, config, muted, MUTED);
			for (const { accountId } of [open, muted, deleted]) {
				const folder = await seedFolder(accountId, "Labels/Work");
				await repos.labelMailbox.put({
					labelId: work,
					accountId,
					mailboxId: folder,
				});
				await seedMail(config, folder);
				await seedMail(config, folder, { isRead: true });
				await seedMail(config, folder, { isDeleted: true });
				// Labelled twice over, and a second message of the same thread.
				const threadId = base36uuid();
				await seedMail(config, folder, { threadId, labelId: work });
				await seedMail(config, folder, { threadId });
			}
			await repos.account.update(deleted.accountId, { deletedAt: NOW });
			for (const mailboxId of [inbox, trash, quiet]) {
				await seedMail(config, mailboxId, { labelId: work });
				await seedMail(config, mailboxId, { labelId: later });
				await seedMail(config, mailboxId);
			}
			await seedMail(base36uuid(), inbox, { labelId: work });

			const { items } = await sidebar(sub);
			const counts = new Map(
				items.filter(isLabel).map((row) => [row.labelId, row.unreadCount]),
			);

			assert.deepEqual(
				counts,
				new Map([
					[work, 5],
					[later, 1],
					[empty, 0],
				] as const),
			);
			for (const [labelId, unreadCount] of counts) {
				const { count } = await get<{ count: number }>(sub, "/threads", {
					labelId,
					unread: "true",
					count: "true",
					results: "false",
				});
				assert.equal(unreadCount, count);
			}
		});

		test("a row carries what the label list and the folder list answer", async () => {
			const sub = base36uuid();
			const config = deriveAccountConfigId(sub);
			const accounts = [await seedAccount(config), await seedAccount(config)];
			const [{ accountId }] = accounts;
			const labelId = await seedLabel(config, "Work");
			await seedLabel(config, "Unfiled");
			const inbox = await seedFolder(accountId, "INBOX");
			const work = await seedFolder(accountId, "Labels/Work", {
				specialUse: [MailboxSpecialUse.Flagged],
			});
			await seedFolder(accounts[1].accountId, "INBOX");
			await repos.labelMailbox.put({ labelId, accountId, mailboxId: work });
			await applyMailboxOverrideChanges(
				repos.accountSetting,
				config,
				accounts[0],
				work,
				{
					displayNameOverride: "Projects",
					muted: MUTED,
				},
			);
			const { messageId: moving } = await repos.message.create({
				messageId: base36uuid(),
				mailboxId: work,
				uid: 1,
				sequenceNumber: 1,
				rfc822Size: 1,
				internalDate: NOW,
			});
			const erased = await seedMail(config, work);
			// The second marker is of a mail that was erased, and counts for nothing.
			for (const messageId of [moving, base36uuid()]) {
				await repos.placementMove.put({
					messageId,
					accountId,
					accountConfigId: config,
					sourceMailboxId: inbox,
					destinationMailboxId: work,
				});
			}
			for (const { messageId, flagName } of [
				{ messageId: moving, flagName: MessageSystemFlag.Seen },
				{ messageId: moving, flagName: MessageSystemFlag.Flagged },
				// Of a mail that is erased below.
				{ messageId: erased, flagName: MessageSystemFlag.Seen },
			]) {
				await repos.flagPush.put({
					messageId,
					flagName,
					accountId,
					accountConfigId: config,
					mailboxId: inbox,
					operation: "add",
				});
			}

			await repos.message.delete(erased, "Gone");

			const { items } = await sidebar(sub);

			const spec = new OpenAPIBackend({ definition: OpenAPISpec, quick: true });
			await spec.init();
			const { valid, errors } = spec.validateResponse(
				{ items },
				"SidebarOperations_listSidebar",
			);
			assert.ok(valid, JSON.stringify(errors));

			const listed = async (account: AccountItem, what: string) =>
				(
					await get<{ items: Record<string, unknown>[] }>(
						sub,
						`/accounts/${account.accountId}/${what}`,
					)
				).items;
			const labels = await listed(accounts[0], "labels");
			const folders = await Promise.all(
				accounts.map((account) => listed(account, "mailboxes")),
			);
			const byId = (rows: Record<string, unknown>[]) =>
				new Map(rows.map((row) => [row.labelId ?? row.mailboxId, row]));
			assert.deepEqual(
				byId(items as unknown as Record<string, unknown>[]),
				byId([
					...labels.map(({ filterCount: _, ...label }) => ({
						kind: "Label",
						...label,
						unreadCount: 0,
					})),
					...folders.flat().map((folder) => ({ kind: "Folder", ...folder })),
				]),
			);
			const inboxRow = items.find(
				(row) => !isLabel(row) && row.mailboxId === inbox,
			) as SidebarFolderRow;
			assert.deepEqual([inboxRow.messageCount, inboxRow.unseenCount], [9, 4]);
		});

		test("the pages of a large sidebar return every row once, in order", async () => {
			const sub = base36uuid();
			const config = deriveAccountConfigId(sub);
			const times = <T>(count: number, seed: (i: number) => Promise<T>) =>
				Promise.all(Array.from({ length: count }, (_, i) => seed(i)));
			await ensureAccountConfig(repos.accountConfig, config);
			const labelIds = await times(501, (i) => seedLabel(config, `label ${i}`));
			const folders = (
				await times(2, async () => {
					const { accountId } = await seedAccount(config);
					return times(260, async (i) => {
						await seedFolder(accountId, `Folder ${i}`);
						return `${accountId} Folder ${i}`;
					});
				})
			).flat();
			const expected = () => [
				...labelIds.toSorted(byBinary),
				...folders.toSorted(byBinary),
			];

			const pages = await threePagesOf(sub);
			assert.deepEqual(placesOf(pages.flat()), expected());
			assert.deepEqual(
				pages.map((page) => page.length),
				[500, 500, 21],
			);

			// Labels that fill the first page exactly, with every folder after it.
			await repos.label.delete(config, labelIds.pop() ?? "");
			assert.deepEqual(placesOf((await threePagesOf(sub)).flat()), expected());
		});

		test("a token resumes after its place, and only among the caller's own accounts", async () => {
			const sub = base36uuid();
			const config = deriveAccountConfigId(sub);
			const foreign = await seedAccount(base36uuid());
			await seedFolder(foreign.accountId, "INBOX");
			const [first, second] = [
				(await seedAccount(config)).accountId,
				(await seedAccount(config)).accountId,
			].sort(byBinary);
			for (const accountId of [first, second]) {
				await seedFolder(accountId, "A");
				await seedFolder(accountId, "C");
			}
			const after = async (place: Record<string, string>) =>
				placesOf((await sidebar(sub, encodeToken(place))).items);

			assert.deepEqual(await after({ accountId: first, fullPath: "B" }), [
				`${first} C`,
				`${second} A`,
				`${second} C`,
			]);
			assert.deepEqual(await after({ accountId: `${first}~`, fullPath: "B" }), [
				`${second} A`,
				`${second} C`,
			]);
			assert.deepEqual(
				await after({ accountId: foreign.accountId, fullPath: "" }),
				[first, second]
					.filter((accountId) => accountId > foreign.accountId)
					.flatMap((accountId) => [`${accountId} A`, `${accountId} C`]),
			);
			const halfAPlace = encodeToken({ accountId: first });
			assert.equal(
				(await send(sub, "/sidebar", { continuationToken: halfAPlace }))
					.statusCode,
				400,
			);
		});

		test("a page runs the same statements, each on its index, for one of everything as for fifty", async () => {
			const statementsFor = async (size: number): Promise<string[]> => {
				const sub = base36uuid();
				const config = deriveAccountConfigId(sub);
				for (let i = 0; i < size; i++) {
					const { accountId } = await seedAccount(config);
					const mailboxId = await seedFolder(accountId, "INBOX");
					const labelId = await seedLabel(config, `label ${i}`);
					await repos.labelMailbox.put({ labelId, accountId, mailboxId });
				}
				return selectsIssuedDuring(() => sidebar(sub));
			};

			const statements = await statementsFor(1);
			assert.equal(statements.length, 11);
			assert.deepEqual(await statementsFor(50), statements);
			const plan = await queryPlan(statements);
			assert.deepEqual(
				plan.filter(
					(step) =>
						/^(SCAN|SEARCH|USE TEMP B-TREE FOR ORDER BY)/.test(step) &&
						!/^SCAN (json_each|label_folder|labelled|drizzle_union)\b/.test(
							step,
						),
				),
				PAGE_PLAN,
			);
		});
	});
};
