/** A finger on the screen, as the browser gets it from a phone. */
import type { CDPSession, Locator, Page } from "@playwright/test";

export interface Point {
	x: number;
	y: number;
}

export const centerOf = async (locator: Locator): Promise<Point> => {
	const box = await locator.boundingBox();
	if (!box) throw new Error("element has no bounding box to touch");
	return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

export const touchEvent = (
	cdp: CDPSession,
	type: "touchStart" | "touchMove" | "touchEnd",
	point?: Point,
): Promise<unknown> =>
	cdp.send("Input.dispatchTouchEvent", {
		type,
		touchPoints: point ? [{ x: point.x, y: point.y, id: 0 }] : [],
	});

export const hold = async (
	page: Page,
	at: Point,
	holdMs: number,
): Promise<void> => {
	const cdp = await page.context().newCDPSession(page);
	await touchEvent(cdp, "touchStart", at);
	await page.waitForTimeout(holdMs);
	await touchEvent(cdp, "touchEnd");
};

export const swipe = async (
	page: Page,
	from: Point,
	to: Point,
): Promise<void> => {
	const cdp = await page.context().newCDPSession(page);
	const steps = 8;
	await touchEvent(cdp, "touchStart", from);
	for (let step = 1; step <= steps; step++) {
		await touchEvent(cdp, "touchMove", {
			x: from.x + ((to.x - from.x) * step) / steps,
			y: from.y + ((to.y - from.y) * step) / steps,
		});
		await page.waitForTimeout(8);
	}
	await touchEvent(cdp, "touchEnd");
};
