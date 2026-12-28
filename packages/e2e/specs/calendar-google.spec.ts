/**
 * A calendar at Google, connected and changed on both sides, against the
 * stand-in of `packages/fake-google` (#1817). It drives the API and no screen.
 *
 * Nothing here asks the app to read the calendar: what changed at Google comes
 * in because Google reports it.
 */
import {
	ApiClient,
	type CalendarEventInstance,
	type ConfigAccount,
	waitFor,
} from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import {
	addGoogleAccount,
	eventWrites,
	google,
	signInAtGoogle,
	titlesAtGoogle,
} from "../src/google.js";
import { provisionIsolatedRun } from "../src/provision.js";
import { googleOnly } from "../src/stack.js";

const WINDOW = { from: "2026-11-02T00:00:00Z", to: "2026-11-09T00:00:00Z" };
const at = (hour: number) => ({
	start: { dateTime: `2026-11-03T${hour}:00:00Z` },
	end: { dateTime: `2026-11-03T${hour + 1}:00:00Z` },
});
const SOON = { intervalMs: 200 };

test.describe("A calendar at Google", () => {
	googleOnly("a connected calendar");
	test.afterEach(() => google.slowDown(0));

	test("takes changes from both sides, and gives Google only what the person did", async () => {
		const api = new ApiClient(await provisionIsolatedRun("E2E Google"));
		const email = await addGoogleAccount("calendar");
		const home = { account: email };
		const planning = await google.addEvent(home, {
			summary: "Planning",
			...at(10),
		});

		const eventOf = async (
			title: string,
		): Promise<CalendarEventInstance | undefined> => {
			const calendar = (await api.listCalendars()).find(
				({ remoteCalendarId }) => remoteCalendarId === email,
			);
			return (await api.listCalendarEvents(WINDOW.from, WINDOW.to)).find(
				({ calendarId, summary }) =>
					calendarId === calendar?.calendarId && summary === title,
			);
		};
		const changesAre = async (state: "Pending" | "PutBack"): Promise<boolean> =>
			(await api.listOpenCalendarChanges()).some(
				({ change }) => change.state === state,
			);
		const arrived = async (title: string): Promise<CalendarEventInstance> => {
			const found = await waitFor(
				async () =>
					(await changesAre("Pending")) ? undefined : eventOf(title),
				(event) => event !== undefined,
				{ ...SOON, what: `"${title}" without a change under way` },
			);
			if (!found) throw new Error("unreachable: waited for it");
			return found;
		};
		const rename = async (from: string, to: string): Promise<void> => {
			const { calendarObjectId, calendarId } = await arrived(from);
			await api.updateCalendarEvent(calendarObjectId, calendarId, {
				summary: to,
			});
		};
		const account = async (): Promise<ConfigAccount | undefined> =>
			(await api.getConfig()).accounts.find((one) => one.email === email);

		// The person signs in, and their events come in.
		const signedIn = await signInAtGoogle(api, email);
		expect(signedIn.get("oauthError")).toBeNull();
		await arrived("Planning");

		// Somebody adds an event at Google.
		await google.addEvent(home, { summary: "Lunch", ...at(12) });
		await arrived("Lunch");

		// The person changes an event.
		await rename("Planning", "Planning for spring");
		await arrived("Planning for spring");
		expect(await titlesAtGoogle(email)).toEqual([
			"Lunch",
			"Planning for spring",
		]);

		// Both sides change it at the same moment: Google looks at nothing that the
		// app asks until both are done.
		await google.slowDown(60_000);
		await rename("Planning for spring", "Planning for autumn");
		await google.changeEvent(home, planning.id, {
			summary: "Planning for summer",
		});
		await google.slowDown(0);
		await waitFor(
			() => changesAre("PutBack"),
			(isPutBack) => isPutBack,
			{ ...SOON, what: "the change to be put back" },
		);
		await arrived("Planning for summer");
		expect(await titlesAtGoogle(email)).toContain("Planning for summer");
		await rename("Planning for summer", "Planning for autumn");
		await arrived("Planning for autumn");
		expect(await titlesAtGoogle(email)).toContain("Planning for autumn");

		// Google ends the sign-in. The change that finds out is put back.
		await google.endSignIn(email);
		await rename("Planning for autumn", "Planning for winter");
		const ended = await waitFor(
			account,
			(one) => one?.signIn?.state === "Ended",
			{ ...SOON, what: "the end of the sign-in" },
		);
		const back = await waitFor(
			() => eventOf("Planning for autumn"),
			(event) => event !== undefined,
			{ ...SOON, what: "the event as Google has it" },
		);
		expect(await changesAre("PutBack")).toBe(true);
		expect((await eventOf("Lunch"))?.summary).toBe("Lunch");

		const again = await signInAtGoogle(api, email);
		expect(again.get("oauthError")).toBeNull();
		await api.updateCalendarEvent(
			back?.calendarObjectId ?? "",
			back?.calendarId ?? "",
			{ summary: "Planning for winter" },
		);
		await arrived("Planning for winter");
		expect((await account())?.accountId).toBe(ended?.accountId);

		// The person removes the account.
		const removed = await api.deleteAccount(ended?.accountId ?? "");
		expect(removed.ok).toBe(true);
		await waitFor(
			() => api.listCalendars(),
			(calendars) =>
				!calendars.some(({ remoteCalendarId }) => remoteCalendarId === email),
			{ ...SOON, what: "the calendar to go with its account" },
		);
		expect(await account()).toBeUndefined();

		expect(await titlesAtGoogle(email)).toEqual([
			"Lunch",
			"Planning for winter",
		]);
		const landed = { method: "PATCH", eventId: planning.id, status: 200 };
		expect(await eventWrites(email)).toEqual([landed, landed, landed]);
	});
});
