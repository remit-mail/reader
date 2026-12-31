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
	it("lasts until three days before the end that Google gives, which can be sooner than asked", async () => {
		const { google, watch } = await signedIn();
		const daysOf = async (requestId: string) => {
			const watched = await watch({ ...REQUEST, requestId });
			assert.ok(watched);
			return Math.round((watched.askAgainAt - Date.now()) / 86_400_000);
		};

		assert.equal(await daysOf("long"), 27);
		await google.limitReports(7 * 86_400);
		assert.equal(await daysOf("short"), 4);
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
	const textsOf = (headers: Headers) => {
		const query = new URLSearchParams();
		const call = readNotification({ headers, query, body: "" });
		return (
			call.kind === "Reports" &&
			call.reports.map(({ signedText }) => signedText)
		);
	};
	const called = (state: string, token?: string) =>
		textsOf(
			new Headers({
				"X-Goog-Resource-State": state,
				...(token && { "X-Goog-Channel-Token": token }),
			}),
		);

	it("brings the signed text back, unless it only says that the reports started", () => {
		assert.deepEqual(called("exists", "signed"), ["signed"]);
		assert.deepEqual(called("not_exists", "signed"), ["signed"]);
		assert.deepEqual(called("exists"), [""]);
		assert.deepEqual(called("sync", "signed"), []);
		assert.deepEqual(textsOf(new Headers()), [""]);
	});
});
