/**
 * The app with its service worker. The other specs block it
 * (`playwright.config.ts`), so one that needs it asks for `withServiceWorker`.
 */
import { expect, type Page } from "@playwright/test";
import { baseUrl } from "./env.js";
import type { StorageState } from "./provision.js";

/** A browser that runs the worker, and that answered Yes to keeping mail. */
export const withServiceWorker = (state: StorageState, origin = baseUrl) => ({
	baseURL: origin,
	serviceWorkers: "allow" as const,
	viewport: { width: 1440, height: 900 },
	storageState: {
		cookies: state.cookies.map((cookie) => ({
			...cookie,
			domain: new URL(origin).hostname,
		})),
		origins: [
			{
				origin,
				localStorage: [{ name: "remit:offline", value: "yes" }],
			},
		],
	},
});

/** The worker saves only what it served, so only for a page that it controls. */
export const waitForWorker = async (page: Page): Promise<void> => {
	await expect
		.poll(
			() => page.evaluate(() => navigator.serviceWorker.controller !== null),
			{ timeout: 30_000 },
		)
		.toBe(true);
};

/** The addresses of the answers this browser keeps for reading offline. */
export const savedMail = (page: Page): Promise<string[]> =>
	page.evaluate(async () => {
		// Opening a database that is gone starts to make a new one, so stop that.
		const opening = indexedDB.open("remit-offline");
		let gone = false;
		opening.onupgradeneeded = () => {
			gone = true;
			opening.transaction?.abort();
		};
		const db = await new Promise<IDBDatabase | undefined>((resolve, reject) => {
			opening.onsuccess = () => resolve(opening.result);
			opening.onerror = () =>
				gone ? resolve(undefined) : reject(opening.error);
		});
		if (!db) return [];
		const reading = db.transaction("data").objectStore("data").getAllKeys();
		const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
			reading.onsuccess = () => resolve(reading.result);
			reading.onerror = () => reject(reading.error);
		});
		db.close();
		return keys.map(String).filter((key) => /^(api|part):/.test(key));
	});
