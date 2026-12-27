import assert from "node:assert/strict";
import { after, test } from "node:test";
import { openD1TestStore } from "../test-d1.js";
import { AddressRepo } from "./i4-address.js";

const { store, close } = await openD1TestStore("mail");
after(close);

const repo = new AddressRepo(store.db, store.db);
const accountConfigId = "config";

// D1 refuses a statement with more than 100 parameters.
test("on D1, a domain typed in Unicode finds the addresses stored in punycode, page after page", async () => {
	for (const [localPart, inboundCount] of [
		["anna", 1],
		["bert", 3],
		["carla", 2],
	] as const) {
		const normalizedEmail = `${localPart}@xn--bcher-kva.example`;
		await repo.createAddress({
			addressId: localPart,
			accountConfigId,
			localPart,
			domain: "xn--bcher-kva.example",
			normalizedEmail,
			normalizedCompound: normalizedEmail,
			inboundCount,
			flags: { vip: { value: localPart === "anna", setAt: 1 } },
		});
	}
	const page = async (search: string, cursor?: string) => {
		const { items, continuationToken } = await repo.listByAccountConfig({
			accountConfigId,
			search,
			limit: 2,
			cursor,
		});
		return { found: items.map((item) => item.addressId), continuationToken };
	};

	const first = await page("bücher.example");
	assert.deepEqual(first.found, ["anna", "bert"]);
	const second = await page("bücher.example", first.continuationToken);
	assert.deepEqual(second, { found: ["carla"], continuationToken: undefined });
	assert.deepEqual((await page("carla@bücher.example")).found, ["carla"]);
});
