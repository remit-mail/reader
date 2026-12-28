/**
 * An Outlook calendar, connected and changed on both sides, against the stand-in
 * of `packages/fake-microsoft` (#2233). It drives the API and no screen.
 *
 * Nothing here asks the app to read the calendar: what changed in Outlook comes
 * in because Microsoft reports it.
 */
import { ApiClient, type CalendarEventInstance, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import {
	addMicrosoftAccount,
	microsoft,
	signInAtMicrosoft,
	titlesInOutlook,
} from "../src/microsoft.js";
import { provisionIsolatedRun } from "../src/provision.js";
import { microsoftOnly } from "../src/stack.js";

const WINDOW = { from: "2026-11-02T00:00:00Z", to: "2026-11-09T00:00:00Z" };
const at = (hour: number) => ({
	start: { dateTime: `2026-11-03T${hour}:00:00`, timeZone: "UTC" },
	end: { dateTime: `2026-11-03T${hour + 1}:00:00`, timeZone: "UTC" },
});
const SOON = { intervalMs: 200 };

test.describe("An Outlook calendar", () => {
	microsoftOnly("a connected calendar");

	test("takes changes from both sides, and keeps all of them after the account goes", async () => {
		const api = new ApiClient(await provisionIsolatedRun("E2E Outlook"));
		const email = await addMicrosoftAccount("calendar");
		const home = { account: email };
		const planning = await microsoft.addEvent(home, {
			subject: "Planning",
			...at(10),
		});
		const arrived = async (title: string): Promise<CalendarEventInstance> => {
			const found = await waitFor(
				async () => {
					const isUnderWay = (await api.listOpenCalendarChanges()).some(
						({ change }) => change.state === "Pending",
					);
					if (isUnderWay) return undefined;
					const events = await api.listCalendarEvents(WINDOW.from, WINDOW.to);
					return events.find(({ summary }) => summary === title);
				},
				(event) => event !== undefined,
				{ ...SOON, what: `"${title}" without a change under way` },
			);
			if (!found) throw new Error("unreachable: waited for it");
			return found;
		};

		// The person signs in, and their events come in.
		const signedIn = await signInAtMicrosoft(api, email, ["Calendar"]);
		expect(signedIn.get("oauthError")).toBeNull();
		await arrived("Planning");

		// Somebody adds an event in Outlook.
		await microsoft.addEvent(home, { subject: "Lunch", ...at(12) });
		const lunch = await arrived("Lunch");

		// The person changes one, makes one and deletes one.
		const { calendarObjectId, calendarId } = await arrived("Planning");
		await api.updateCalendarEvent(calendarObjectId, calendarId, {
			summary: "Planning for spring",
		});
		await arrived("Planning for spring");
		await api.createCalendarEvent({
			calendarId,
			summary: "Dinner",
			start: "2026-11-03T18:00:00Z",
			end: "2026-11-03T19:00:00Z",
		});
		await arrived("Dinner");
		const deleted = await api.deleteCalendarEvent(
			lunch.calendarObjectId,
			calendarId,
		);
		expect(deleted.ok).toBe(true);
		await waitFor(
			() => titlesInOutlook(email),
			(titles) => !titles.includes("Lunch"),
			{ ...SOON, what: "the event to go in Outlook" },
		);

		// Somebody changes the same event in Outlook after that.
		await microsoft.changeEvent(home, planning.id, {
			subject: "Planning for summer",
		});
		await arrived("Planning for summer");

		// The person removes the account.
		const [account] = (await api.getConfig()).accounts.filter(
			(one) => one.email === email,
		);
		expect((await api.deleteAccount(account.accountId)).ok).toBe(true);
		await waitFor(
			() => api.listCalendars(),
			(calendars) => !calendars.some((one) => one.calendarId === calendarId),
			{ ...SOON, what: "the calendar to go with its account" },
		);
		expect(await titlesInOutlook(email)).toEqual([
			"Dinner",
			"Planning for summer",
		]);
	});
});
