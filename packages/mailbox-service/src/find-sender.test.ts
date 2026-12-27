import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AddressFlags } from "@remit/data-ports";
import { deriveAddressId } from "@remit/data-ports/id";
import { findSender, isSameAddress, mergeSenderFlags } from "./find-sender.js";
import { openStore, type Store } from "./test-helpers/test-store.js";

const CONFIG = "acc-1";
const DECODED = "info@bücher.example";
const ASCII = "info@xn--bcher-kva.example";

const blocked = { value: true, setAt: 1 };

let store: Store;
beforeEach(async () => {
	store = await openStore();
});
afterEach(() => store.close());

const add = (email: string, flags: AddressFlags = {}) => {
	const [localPart, domain] = email.split("@");
	return store.address.createAddress({
		addressId: deriveAddressId(CONFIG, email),
		accountConfigId: CONFIG,
		localPart,
		domain,
		normalizedEmail: email,
		normalizedCompound: email,
		flags,
	});
};

const find = (email: string) => findSender(store.address, CONFIG, email);

describe("findSender", () => {
	for (const [stored, asked] of [
		[ASCII, DECODED],
		[DECODED, ASCII],
		[ASCII, "Info@BÜCHER.example"],
	]) {
		it(`finds ${stored} for ${asked}`, async () => {
			await add(stored, { blocked });

			const sender = await find(asked);

			assert.equal(sender?.normalizedEmail, stored);
			assert.deepEqual(sender?.flags.blocked, blocked);
		});
	}

	for (const [stored, asked] of [
		["info@bank.example", "info@ｂａｎｋ.example"],
		["info@bank.example", "info@bank%2eexample"],
		["info@bucher.example", DECODED],
		["info@strasse.example", "info@straße.example"],
		["other@xn--bcher-kva.example", DECODED],
	]) {
		it(`does not find ${stored} for ${asked}`, async () => {
			await add(stored, { blocked });

			assert.equal(await find(asked), undefined);
		});
	}

	it("puts the row of the spelling asked for first and adds what only the other one says", async () => {
		await add(DECODED, { category: { value: "social", setAt: 1 } });
		await add(ASCII, {
			blocked,
			category: { value: "marketing", setAt: 2 },
			wellknown: { value: true, setAt: 1 },
		});

		const sender = await find(DECODED);

		assert.equal(sender?.normalizedEmail, DECODED);
		assert.equal(sender?.flags.category?.value, "social");
		assert.deepEqual(sender?.flags.blocked, blocked);
		assert.equal(sender?.flags.wellknown, undefined);
	});

	it("keeps never spam when the other spelling is blocked", async () => {
		await add(DECODED, { neverSpam: { value: true, setAt: 1 } });
		await add(ASCII, { blocked });

		assert.equal((await find(DECODED))?.flags.blocked, undefined);
	});
});

describe("isSameAddress", () => {
	it("takes both spellings of a domain for one address, and no look-alike", () => {
		assert.equal(isSameAddress(ASCII, "Info@Bücher.example"), true);
		assert.equal(isSameAddress(DECODED, ASCII), true);
		assert.equal(isSameAddress("info@bucher.example", DECODED), false);
	});
});

describe("mergeSenderFlags", () => {
	it("sets and clears a choice on both spellings", async () => {
		const sender = await add(ASCII);
		await add(DECODED, { category: { value: "social", setAt: 1 } });

		await mergeSenderFlags(store.address, CONFIG, sender, {
			category: { value: "marketing", setAt: 2 },
		});
		assert.equal((await find(DECODED))?.flags.category?.value, "marketing");

		await mergeSenderFlags(store.address, CONFIG, sender, { category: null });
		assert.equal((await find(DECODED))?.flags.category, undefined);
	});
});
