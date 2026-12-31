/** The calendar of the stand-in, over HTTP as an app asks for it. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { type EventFacts, occurrenceOf, startFakeMicrosoft } from "./index.js";
import type { MicrosoftEvent, Recurrence } from "./types.js";

const PERSON = "ada@example.com";
const HOME = { account: PERSON };
const GUEST = "guest@example.org";
const HOST = "host@example.org";
const ZONE = "W. Europe Standard Time";
const MAIN = "me/calendar/events";

const at = (dateTime: string, timeZone = ZONE) => ({ dateTime, timeZone });
const NINE: EventFacts = {
	subject: "Planning",
	start: at("2026-03-02T09:00:00"),
	end: at("2026-03-02T10:00:00"),
};
const DAILY: Recurrence = {
	pattern: { type: "daily", interval: 1 },
	range: { type: "numbered", startDate: "2026-03-02", numberOfOccurrences: 4 },
};
const guest = (address: string) => ({ emailAddress: { address } });

const signedIn = async () => {
	const microsoft = await startFakeMicrosoft();
	after(() => microsoft.close());
	await microsoft.addAccount({ email: PERSON });
	const token = await microsoft.accessToken(PERSON);
	const ask = async (
		method: string,
		path: string,
		{ body, query = {}, headers = {} }: Asked = {},
	) => {
		const { search } = Object.assign(new URL(microsoft.origin), {
			search: new URLSearchParams(query).toString(),
		});
		const response = await fetch(`${microsoft.origin}/v1.0/${path}${search}`, {
			method,
			headers: { authorization: `Bearer ${token}`, ...headers },
			body: body && JSON.stringify(body),
		});
		const text = await response.text();
		return {
			status: response.status,
			body: text ? JSON.parse(text) : undefined,
		};
	};
	const get = async (path: string, query = {}) => {
		const { status, body } = await ask("GET", path, { query });
		assert.equal(status, 200, JSON.stringify(body));
		return body;
	};
	const mails = async () =>
		(await microsoft.messages()).map(({ kind, to }) => `${kind} ${to}`);
	return { microsoft, ask, get, mails };
};

interface Asked {
	body?: object;
	query?: Record<string, string>;
	headers?: Record<string, string>;
}

const codeOf = ({ status, body }: { status: number; body?: unknown }) => [
	status,
	(body as { error: { code?: string } }).error.code,
];

describe("a call to the calendar", () => {
	it("needs a token with the permission for it", async () => {
		const { microsoft, ask } = await signedIn();
		assert.deepEqual(
			codeOf(
				await ask("GET", MAIN, { headers: { authorization: "Bearer no" } }),
			),
			[401, "InvalidAuthenticationToken"],
		);
		await microsoft.failNext({
			path: "/events",
			with: { status: 429, reason: "ApplicationThrottled" },
		});
		assert.deepEqual(codeOf(await ask("GET", MAIN)), [
			429,
			"ApplicationThrottled",
		]);
	});
});

describe("the calendars", () => {
	it("are the main one, and those that were added", async () => {
		const { microsoft, ask, get } = await signedIn();
		await microsoft.addCalendar(PERSON, {
			id: "team",
			name: "Team",
			owner: HOST,
			canEdit: false,
		});
		const [main, team] = (await get("me/calendars")).value;
		assert.equal(main.isDefaultCalendar, true);
		assert.equal((await get("me/calendar")).id, main.id);
		assert.deepEqual([team.owner.address, team.canEdit], [HOST, false]);
		const { id } = await microsoft.addEvent(
			{ account: PERSON, calendar: "team" },
			NINE,
		);
		const events = "me/calendars/team/events";
		for (const [method, path] of [
			["POST", events],
			["PATCH", `${events}/${id}`],
			["DELETE", `${events}/${id}`],
			["POST", `${events}/${id}/accept`],
		] as const) {
			const answer = await ask(method, path, { body: NINE });
			assert.deepEqual(codeOf(answer), [403, "ErrorAccessDenied"]);
		}

		await microsoft.moveTo(PERSON, "ada@example.net");
		const after = (await get("me/calendars")).value;
		assert.deepEqual(
			after.map((one: typeof main) => one.owner.address),
			["ada@example.net", HOST],
		);
		await microsoft.removeCalendar(PERSON, "team");
		assert.deepEqual(codeOf(await ask("GET", "me/calendars/team")), [
			404,
			"ErrorItemNotFound",
		]);
	});
});

describe("the events of a calendar", () => {
	it("come in pages, in UTC, with only the fields that were asked", async () => {
		const { microsoft, ask, get } = await signedIn();
		for (let count = 0; count < 12; count += 1) {
			await microsoft.addEvent(HOME, { ...NINE, subject: `Event ${count}` });
		}
		const query = { $select: "subject,start", $count: "true" };
		const first = await get(MAIN, query);
		assert.equal(first["@odata.count"], 12);
		assert.equal(first.value.length, 10);
		assert.deepEqual(
			Object.keys(first.value[0]).sort(),
			["@odata.etag", "id", "start", "subject"].sort(),
		);
		assert.deepEqual(
			first.value[0].start,
			at("2026-03-02T08:00:00.0000000", "UTC"),
		);
		const next = new URL(first["@odata.nextLink"]);
		const last = await get(MAIN, Object.fromEntries(next.searchParams));
		assert.equal(last.value.length, 2);
		assert.equal(last["@odata.nextLink"], undefined);
		assert.deepEqual(
			codeOf(await ask("GET", MAIN, { query: { $top: "1001" } })),
			[400, "ErrorInvalidParameter"],
		);
	});

	it("have their description as HTML, or as text when somebody prefers that", async () => {
		const { ask } = await signedIn();
		const { body: made } = await ask("POST", MAIN, {
			body: { ...NINE, body: { contentType: "html", content: "<b>Hi</b>" } },
		});
		assert.match(made.body.content, /<html>.*Hi/);
		const { body } = await ask("GET", `${MAIN}/${made.id}`, {
			headers: { prefer: 'outlook.body-content-type="text"' },
		});
		assert.deepEqual(body.body, { contentType: "text", content: "Hi" });
	});
});

describe("a write", () => {
	it("tells the guests, and an update of only the guests tells only those", async () => {
		const { ask, mails } = await signedIn();
		const { status, body } = await ask("POST", MAIN, {
			body: { ...NINE, attendees: [guest(GUEST)] },
		});
		assert.equal(status, 201);
		const path = `${MAIN}/${body.id}`;
		await ask("PATCH", path, { body: { showAs: "free" } });
		assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
		await ask("PATCH", path, {
			body: { attendees: [guest(GUEST), guest("b@example.org")] },
		});
		await ask("PATCH", path, { body: { attendees: [guest(GUEST)] } });
		await ask("PATCH", path, { body: { subject: "Later" } });
		assert.equal((await ask("DELETE", path)).status, 204);
		assert.deepEqual((await mails()).slice(1), [
			"Invitation b@example.org",
			"Cancellation b@example.org",
			`Update ${GUEST}`,
			`Cancellation ${GUEST}`,
		]);
	});

	it("is refused as Microsoft documents it", async () => {
		const { ask } = await signedIn();
		const ends = (range: object) => ({
			...DAILY,
			range: { ...DAILY.range, ...range },
		});
		for (const [body, code] of [
			[{ subject: "No time" }, "ErrorInvalidRequest"],
			[
				{ ...NINE, end: at("2026-03-01T09:00:00") },
				"ErrorCalendarEndDateIsEarlierThanStartDate",
			],
			[{ ...NINE, isAllDay: true }, "ErrorInvalidRequest"],
			[{ ...NINE, attendees: [guest("nobody")] }, "ErrorInvalidRequest"],
			[
				{ ...NINE, recurrence: ends({ startDate: "2026-03-01" }) },
				"ErrorPropertyValidationFailure",
			],
			[
				{
					...NINE,
					recurrence: ends({ type: "endDate", endDate: "2026-03-01" }),
				},
				"ErrorRecurrenceHasNoOccurrence",
			],
		] as const) {
			assert.deepEqual(codeOf(await ask("POST", MAIN, { body })), [400, code]);
		}
		const { status } = await ask("POST", MAIN, {
			body: { ...NINE, start: at("2026-03-02T09:00:00", "Mars Time") },
		});
		assert.equal(status, 501);
	});

	it("doesn't guess what a second event with one transactionId is", async () => {
		const { ask } = await signedIn();
		const body = { ...NINE, transactionId: "once" };
		assert.equal((await ask("POST", MAIN, { body })).status, 201);
		assert.equal((await ask("POST", MAIN, { body })).status, 501);
	});
});

describe("a series", () => {
	const series = async () => {
		const world = await signedIn();
		const { id } = await world.microsoft.addEvent(HOME, {
			...NINE,
			recurrence: DAILY,
		});
		const instances = async (from = "2026-03-01", until = "2026-04-01") =>
			(
				await world.get(`${MAIN}/${id}/instances`, {
					startDateTime: `${from}T00:00:00Z`,
					endDateTime: `${until}T00:00:00Z`,
				})
			).value as MicrosoftEvent[];
		return { ...world, id, instances };
	};

	it("gives its dates, and by its id those that differ", async () => {
		const { ask, get, id, instances } = await series();
		const [, second, third] = await instances();
		assert.equal((await instances("2026-03-04", "2026-03-05")).length, 1);
		assert.equal(second?.type, "occurrence");
		assert.equal(second.originalStart, "2026-03-03T08:00:00Z");
		await ask("PATCH", `${MAIN}/${second.id}`, { body: { subject: "Later" } });
		await ask("DELETE", `${MAIN}/${third?.id}`);
		assert.deepEqual(
			(await instances()).map(({ type, subject }) => `${type} ${subject}`),
			["occurrence Planning", "exception Later", "occurrence Planning"],
		);

		const whole = await get(`${MAIN}/${id}`, {
			$select: "subject,cancelledOccurrences,exceptionOccurrences",
			$expand: "exceptionOccurrences",
		});
		assert.deepEqual(whole.cancelledOccurrences, [`OID.${id}.2026-03-04`]);
		assert.equal(whole.exceptionOccurrences[0].id, second.id);
		const plain = await get(`${MAIN}/${id}`);
		assert.equal(plain.cancelledOccurrences, undefined);

		// Another start is another series.
		await ask("PATCH", `${MAIN}/${id}`, {
			body: { start: at("2026-03-02T08:00:00") },
		});
		assert.equal((await instances()).length, 4);
	});

	it("refuses a date that passes its neighbour, and a question without a window", async () => {
		const { ask, id, instances, microsoft } = await series();
		const [, second] = await instances();
		const path = `${MAIN}/${second?.id}`;
		const to = (day: string) => ({
			start: at(`${day}T09:00:00`),
			end: at(`${day}T10:00:00`),
		});
		assert.deepEqual(
			codeOf(await ask("PATCH", path, { body: to("2026-03-05") })),
			[400, "ErrorOccurrenceCrossingBoundary"],
		);
		assert.deepEqual(
			codeOf(await ask("PATCH", path, { body: { recurrence: DAILY } })),
			[400, "ErrorInvalidRequest"],
		);
		assert.deepEqual(codeOf(await ask("GET", `${MAIN}/${id}/instances`)), [
			400,
			"ErrorInvalidParameter",
		]);
		assert.deepEqual(
			codeOf(await ask("GET", `${MAIN}/${occurrenceOf(id, "2027-01-01")}`)),
			[404, "ErrorItemNotFound"],
		);
		const single = await microsoft.addEvent(HOME, NINE);
		const { value } = (
			await ask("GET", `${MAIN}/${single.id}/instances`, {
				query: { startDateTime: "2026-03-01", endDateTime: "2026-04-01" },
			})
		).body;
		assert.deepEqual(value, []);
	});
});

describe("a report of changes", () => {
	const ORIGIN = "https://remit.example";
	const soon = (minutes = 10_000) =>
		new Date(Date.now() + minutes * 60_000).toISOString();
	const wanted = {
		changeType: "created,updated,deleted",
		notificationUrl: `${ORIGIN}/reports`,
		resource: "me/events",
		expirationDateTime: soon(),
		clientState: "mine",
	};
	/** An address that hears reports, and gives the text of a check back. */
	const listening = async () => {
		const world = await signedIn();
		const heard: string[] = [];
		const server = createServer(async (request, response) => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk);
			const { searchParams } = new URL(request.url ?? "", ORIGIN);
			const text = searchParams.get("validationToken");
			if (text === null) heard.push(Buffer.concat(chunks).toString());
			response
				.writeHead(text === null ? 202 : 200, { "content-type": "text/plain" })
				.end(text);
		}).listen(0, "127.0.0.1");
		after(() => server.close());
		await once(server, "listening");
		const { port } = server.address() as AddressInfo;
		await world.microsoft.routeReports(ORIGIN, `http://127.0.0.1:${port}`);
		const outcomes = async () => {
			for (;;) {
				const reports = await world.microsoft.reports();
				if (reports.every(({ outcome }) => outcome !== "Sending")) {
					return reports.map(({ kind, outcome }) => `${kind} ${outcome}`);
				}
				await setTimeout(5);
			}
		};
		return { ...world, heard, outcomes };
	};

	it("comes for every change, until nobody wants it any more", async () => {
		const { microsoft, ask, get, heard, outcomes } = await listening();
		const { status, body } = await ask("POST", "subscriptions", {
			body: wanted,
		});
		assert.equal(status, 201);
		assert.equal((await get("subscriptions")).value[0].clientState, null);
		assert.deepEqual(
			codeOf(await ask("POST", "subscriptions", { body: wanted })),
			[409, "ExtensionError"],
		);

		const { id } = await microsoft.addEvent(HOME, NINE);
		await microsoft.changeEvent(HOME, id, { subject: "Later" });
		await microsoft.deleteEvent(HOME, id);
		assert.deepEqual(await outcomes(), [
			"AddressCheck 200",
			"Change 202",
			"Change 202",
			"Change 202",
		]);
		assert.deepEqual(
			heard
				.map((text) => JSON.parse(text).value[0])
				.map(({ changeType, clientState }) => [changeType, clientState])
				.sort(),
			[
				["created", "mine"],
				["deleted", "mine"],
				["updated", "mine"],
			],
		);

		const path = `subscriptions/${body.id}`;
		assert.equal((await ask("DELETE", path)).status, 204);
		assert.equal((await ask("DELETE", path)).status, 404);
		await ask("POST", "subscriptions", { body: wanted });
		await microsoft.endSignIn(PERSON);
		await microsoft.addEvent(HOME, NINE);
		assert.equal((await outcomes()).length, 5);
	});

	it("rests on the access token of whoever made or renewed the request", async () => {
		const { microsoft, ask, heard, outcomes } = await listening();
		const lifecycleNotificationUrl = `${ORIGIN}/warnings`;
		const { body } = await ask("POST", "subscriptions", {
			body: { ...wanted, lifecycleNotificationUrl },
		});
		const path = `subscriptions/${body.id}`;
		const as = async (account: string) => ({
			authorization: `Bearer ${await microsoft.accessToken(account)}`,
		});
		const renew = async (account = PERSON) =>
			ask("PATCH", path, {
				headers: await as(account),
				body: { expirationDateTime: soon() },
			});
		const minutes = (count: number) => microsoft.passTime(count * 60);

		await minutes(44);
		assert.equal((await outcomes()).length, 2);
		await minutes(2);
		await minutes(1);
		assert.deepEqual((await outcomes()).slice(2), ["Warning 202"]);
		const [warning] = JSON.parse(heard[0] ?? "").value;
		assert.equal(warning.lifecycleEvent, "reauthorizationRequired");
		assert.equal(warning.subscriptionId, body.id);
		assert.equal(warning.clientState, "mine");
		assert.ok(!("changeType" in warning));

		const renewed = await renew();
		assert.equal(renewed.status, 200);
		assert.equal(renewed.body.clientState, "mine");
		await minutes(30);
		await microsoft.addEvent(HOME, NINE);
		assert.deepEqual((await outcomes()).slice(3), ["Change 202"]);
		await minutes(31);
		await microsoft.addEvent(HOME, NINE);
		assert.equal((await outcomes()).length, 4);

		await microsoft.addAccount({ email: "eve@example.com" });
		assert.equal((await renew("eve@example.com")).status, 404);
		const headers = await as(PERSON);
		assert.equal((await ask("DELETE", path, { headers })).status, 204);
		assert.equal((await renew()).status, 404);
	});

	it("has no warning unless the request asked for it from the start", async () => {
		const { microsoft, ask, outcomes } = await listening();
		const { body } = await ask("POST", "subscriptions", { body: wanted });
		const late = await ask("PATCH", `subscriptions/${body.id}`, {
			body: { lifecycleNotificationUrl: `${ORIGIN}/warnings` },
		});
		assert.deepEqual(codeOf(late), [400, "InvalidRequest"]);

		await microsoft.passTime(50 * 60);
		assert.deepEqual(await outcomes(), ["AddressCheck 200"]);
	});

	it("is refused for an address that Microsoft can't use", async () => {
		const { ask } = await listening();
		for (const [other, code] of [
			[{ notificationUrl: "http://remit.example" }, "InvalidRequest"],
			[{ clientState: "x".repeat(129) }, "InvalidRequest"],
			[{ expirationDateTime: soon(10_090) }, "InvalidRequest"],
			[{ notificationUrl: "https://nobody.example" }, "ValidationError"],
			[
				{ lifecycleNotificationUrl: "https://nobody.example" },
				"ValidationError",
			],
		] as const) {
			const answer = await ask("POST", "subscriptions", {
				body: { ...wanted, ...other },
			});
			assert.deepEqual(codeOf(answer), [400, code]);
		}
	});
});
