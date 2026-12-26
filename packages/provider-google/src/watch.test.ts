import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { startFakeGoogle } from "@remit/fake-google";
import { googleCaller } from "./call.js";
import { googleCalendarReports } from "./watch.js";

const PERSON = "ada@example.com";
const REQUEST = {
	requestId: "request-1",
	address: "https://remit.example/api/calendar-notifications/google",
	signedText: "signed",
};

const signedIn = async () => {
	const google = await startFakeGoogle();
	after(() => google.close());
	await google.addAccount({ email: PERSON });
	const token = await google.accessToken(PERSON);
	const { watch } = googleCalendarReports(
		googleCaller(`${google.origin}/calendar/v3`),
	);
	return {
		google,
		watch: (request = REQUEST) => watch(token, PERSON, request),
	};
};

describe("asking for reports of changes", () => {
	it("gives the end that Google gives, which can be sooner than asked", async () => {
		const { google, watch } = await signedIn();
		const daysOf = async (requestId: string) => {
			const watched = await watch({ ...REQUEST, requestId });
			assert.ok(watched);
			return Math.round((watched.until - Date.now()) / 86_400_000);
		};

		assert.equal(await daysOf("long"), 30);
		await google.limitReports(7 * 86_400);
		assert.equal(await daysOf("short"), 7);
	});

	it("gives nothing for a calendar without reports, and throws at any other refusal", async () => {
		const { google, watch } = await signedIn();
		await google.failNext({
			path: "/watch",
			with: { status: 400, reason: "pushNotSupportedForRequestedResource" },
		});

		assert.equal(await watch(), null);
		await watch();
		await assert.rejects(watch(), /channelIdNotUnique/);
	});
});

describe("a call from Google", () => {
	const { readNotification } = googleCalendarReports(() => assert.fail());
	const called = (state: string, token?: string) =>
		readNotification(
			new Headers({
				"X-Goog-Resource-State": state,
				...(token && { "X-Goog-Channel-Token": token }),
			}),
		);

	it("brings the signed text back, unless it only says that the reports started", () => {
		assert.equal(called("exists", "signed"), "signed");
		assert.equal(called("not_exists", "signed"), "signed");
		assert.equal(called("exists"), "");
		assert.equal(called("sync", "signed"), null);
		assert.equal(readNotification(new Headers()), "");
	});
});
