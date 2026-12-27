import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { AccountRemovedError } from "@remit/data-ports/errors";
import { base36uuid } from "@remit/data-ports/id";
import { storageUntilRemoved } from "./storage-until-removed.js";
import {
	openStore,
	type Store,
	seedAccount,
} from "./test-helpers/test-store.js";

const TEXT = "the text of a mail";

describe("storageUntilRemoved", () => {
	let store: Store;

	before(async () => {
		store = await openStore();
	});

	after(async () => {
		await store.close();
	});

	/** A mail of an account that is there, and its text in the storage. */
	const arrange = async () => {
		const account = await seedAccount(store);
		const { accountId, accountConfigId } = account;
		const messageId = base36uuid();
		const storage = store.storage();
		return {
			account,
			storage,
			mail: {
				accountConfigId,
				accountId,
				messageId,
				content: Buffer.from(TEXT),
			},
			stored: async () =>
				(
					await storage.retrieveMessageBody(
						accountConfigId,
						accountId,
						messageId,
					)
				)?.toString(),
		};
	};

	test("keeps the file of an account that is there", async () => {
		const { storage, mail, stored } = await arrange();

		await storageUntilRemoved(storage, store.account).storeMessageBody(mail);

		assert.equal(await stored(), TEXT);
	});

	test("keeps no file of an account that is being removed, or is gone", async () => {
		const removals = [
			(accountId: string) => store.account.markRemoved(accountId, Date.now()),
			(accountId: string) => store.account.delete(accountId),
		];
		for (const remove of removals) {
			const { account, storage, mail, stored } = await arrange();
			await remove(account.accountId);

			await assert.rejects(
				storageUntilRemoved(storage, store.account).storeMessageBody(mail),
				AccountRemovedError,
			);

			assert.equal(await stored(), undefined);
		}
	});

	test("leaves the file that is there when a job may store nothing more", async () => {
		const { account, storage, mail, stored } = await arrange();
		await storage.storeMessageBody(mail);

		await assert.rejects(
			storageUntilRemoved(storage, store.account, async () => {
				throw new AccountRemovedError(account.accountId);
			}).storeMessageBody({ ...mail, content: Buffer.from("older") }),
			AccountRemovedError,
		);

		assert.equal(await stored(), TEXT);
	});

	test("keeps the file when nobody can say whether the account is there", async () => {
		const { storage, mail, stored } = await arrange();
		const accounts = {
			get: async () => {
				throw new Error("the database is away");
			},
		};

		await assert.rejects(
			storageUntilRemoved(storage, accounts).storeMessageBody(mail),
			/the database is away/,
		);

		assert.equal(await stored(), TEXT);
	});
});
