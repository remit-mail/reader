/**
 * Subscribing a calendar to a read-only iCalendar URL (#1261).
 *
 * The suite has no address on the public internet, so the feed is one of the
 * deployment's own secret addresses (#1067): it can be read, and it is refused.
 * What a feed's events become is in the unit tests of `calendar-service` and of
 * the backend's calendar handlers.
 */
import { waitFor } from "../src/api.js";
import { subscribeEarlier } from "../src/database.js";
import { webFromStack } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";
import { databaseOnly } from "../src/stack.js";

const DESKTOP = { width: 1512, height: 864 };
test.use({ viewport: DESKTOP });

const WINDOW = {
	from: "2026-11-16T00:00:00+00:00",
	to: "2026-12-07T00:00:00+00:00",
};

const REFUSED =
	"this address can't be used, because a subscription needs an address on the public internet";

test.describe("Subscribing to a calendar feed", () => {
	test("refuses an address inside the server's own network, and adds no calendar", async ({
		page,
		api,
	}) => {
		const run = Date.now().toString(36);
		const source = await api.createCalendar({
			urlSegment: `ics-source-${run}`,
			displayName: `Harbour source ${run}`,
		});
		const { feedToken } = await api.putCalendarFeed(source.calendarId);
		const name = `Harbour rota ${run}`;

		await page.goto("/settings/calendars");
		const form = page.getByRole("region", { name: "Subscribe to a calendar" });
		await expect(form).toBeVisible({ timeout: 30_000 });
		await form.getByLabel("Calendar name").fill(name);
		await form
			.getByLabel("Calendar address")
			.fill(`${webFromStack}/feeds/calendar/${feedToken}.ics`);
		const answered = page.waitForResponse(
			(response) =>
				response.url().endsWith("/calendars") &&
				response.request().method() === "POST",
		);
		await form.getByRole("button", { name: "Subscribe" }).click();

		expect(await (await answered).json()).toMatchObject({
			code: "invalid_subscription_url",
			details: { reason: "address_refused" },
		});
		await expect(form.getByRole("alert")).toContainText(
			"The calendar was not added.",
		);
		expect(
			(await api.listCalendars()).some(
				(calendar) => calendar.displayName === name,
			),
		).toBe(false);

		await api.deleteCalendar(source.calendarId);
	});

	test("keeps the events of an earlier subscription, and says why it gets no new ones", async ({
		page,
		api,
	}) => {
		databaseOnly("no public surface makes a subscription to this address");
		const run = Date.now().toString(36);
		const source = await api.createCalendar({
			urlSegment: `look-source-${run}`,
			displayName: `Look source ${run}`,
		});
		const name = `Look feed ${run}`;
		const { calendarId } = await api.createCalendar({
			urlSegment: `look-feed-${run}`,
			displayName: name,
		});
		const known = `Dredger inspection ${run}`;
		for (const [calendar, summary, hour] of [
			[calendarId, known, "09"],
			[source.calendarId, `Crane inspection ${run}`, "13"],
		]) {
			await api.createCalendarEvent({
				calendarId: calendar,
				summary,
				start: `2026-11-18T${hour}:00:00+00:00`,
				end: `2026-11-18T${hour}:30:00+00:00`,
			});
		}
		const { feedToken } = await api.putCalendarFeed(source.calendarId);
		subscribeEarlier(
			calendarId,
			`${webFromStack}/feeds/calendar/${feedToken}.ics`,
		);

		await page.goto(`/calendar/week/2026-11-18?calendarId=${calendarId}`);
		await expect(page.getByRole("button", { name: known })).toBeVisible({
			timeout: 30_000,
		});
		const subscribed = await waitFor(
			async () =>
				(await api.listCalendars()).find(
					(calendar) => calendar.calendarId === calendarId,
				),
			(calendar) => (calendar?.subscriptionCheckedAt ?? 0) > 0,
			{ what: "the calendar to be read because somebody opened it" },
		);
		expect(subscribed?.subscriptionError).toBe(REFUSED);
		const events = (
			await api.listCalendarEvents(WINDOW.from, WINDOW.to)
		).filter((item) => item.calendarId === calendarId);
		expect(events.map(({ summary }) => summary)).toEqual([known]);

		const added = await api.request("POST", "/calendar-events", {
			calendarId,
			summary: "Smuggled in",
			start: "2026-11-18T12:00:00+00:00",
			end: "2026-11-18T13:00:00+00:00",
		});
		expect(added.status).toBe(400);
		expect((await added.json()).code).toBe("read_only_calendar");

		await page.goto("/settings/calendars");
		const card = page.getByRole("region", { name });
		await expect(card.getByText(/Read-only, from/)).toBeVisible({
			timeout: 30_000,
		});
		await expect(card.getByText(REFUSED)).toBeVisible();
		await card.getByRole("button", { name: "Pause updates" }).click();
		await expect(
			card.getByRole("button", { name: "Resume updates" }),
		).toBeVisible();

		await api.deleteCalendar(calendarId);
		await api.deleteCalendar(source.calendarId);
	});
});
