import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { letGoOfMail } from "./let-go.js";

const folderOf = (mails: number) => {
	let left = mails;
	const asked: (number | undefined)[] = [];
	return {
		asked,
		left: () => left,
		letGo: async (_mailboxId: string, limit: number, before?: number) => {
			asked.push(before);
			const went = Math.min(limit, left);
			left -= went;
			return went;
		},
	};
};

describe("letGoOfMail", () => {
	it("goes on until nothing is left, with the date it got", async () => {
		const folder = folderOf(250);
		let renewed = 0;
		const lease = {
			renew: async () => {
				renewed += 1;
			},
		};

		assert.deepEqual(await letGoOfMail(folder, lease, "folder", 9), {
			letGo: 250,
			hasMore: false,
		});
		assert.deepEqual(new Set(folder.asked), new Set([9]));
		assert.equal(renewed, folder.asked.length);
	});

	it("stops at 1,000 mails and says that there can be more", async () => {
		const folder = folderOf(1500);
		const lease = { renew: async () => {} };

		assert.deepEqual(await letGoOfMail(folder, lease, "folder"), {
			letGo: 1000,
			hasMore: true,
		});
		assert.equal(folder.left(), 500);
	});

	it("lets go of nothing more once the lease is lost", async () => {
		const folder = folderOf(500);
		let renewals = 0;
		const lease = {
			renew: async () => {
				renewals += 1;
				if (renewals === 3) throw new Error("lost");
			},
		};

		await assert.rejects(letGoOfMail(folder, lease, "folder"), /lost/);
		assert.equal(folder.left(), 300);
	});
});
