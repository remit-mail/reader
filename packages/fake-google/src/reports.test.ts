import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import { NOON, type Page, PERSON, signedIn } from "./test-helpers.js";

const EVENTS = "/calendars/primary/events";
const HOME = { account: PERSON };
const WATCH = {
	id: "channel-1",
	type: "web_hook",
	address: "https://remit.example/api/calendar-notifications/google",
	token: "signed",
};

/** A server that keeps the calls it gets, and waits for a number of them. */
const listening = async () => {
	const calls: { path?: string; headers: IncomingHttpHeaders }[] = [];
	const server = createServer((request, response) => {
		calls.push({ path: request.url, headers: request.headers });
		response.writeHead(204).end();
		server.emit("call");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	after(() => server.close());
	return {
		to: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		got: async (count: number) => {
			while (calls.length < count) await once(server, "call");
			return calls;
		},
	};
};

const watched = async (body: object = {}) => {
	const { google, api } = await signedIn();
	const { to, got } = await listening();
	await google.routeReports("https://remit.example", to);
	const { status, body: channel } = await api<Record<string, string>>(
		"POST",
		`${EVENTS}/watch`,
		{ ...WATCH, ...body },
	);
	assert.equal(status, 200);
	return { google, api, got, channel };
};

const daysLeft = (channel: Record<string, string>) =>
	Math.round((Number(channel.expiration) - Date.now()) / 86_400_000);

describe("the reports of changes", () => {
	it("say that they started, and then that something changed", async () => {
		const { google, api, got, channel } = await watched();
		assert.equal(daysLeft(channel), 7);
		await got(1);
		await google.addEvent(HOME, { id: "theirs", ...NOON });
		await got(2);
		await api("PATCH", `${EVENTS}/theirs`, { summary: "Ours" });
		const calls = await got(3);

		assert.deepEqual(
			calls.map(({ path, headers }) => [
				path,
				headers["x-goog-channel-id"],
				headers["x-goog-channel-token"],
				headers["x-goog-resource-state"],
			]),
			["sync", "exists", "exists"].map((state) => [
				"/api/calendar-notifications/google",
				"channel-1",
				"signed",
				state,
			]),
		);
		const numbers = calls.map(({ headers }) =>
			Number(headers["x-goog-message-number"]),
		);
		assert.equal(numbers[0], 1);
		assert.ok(
			numbers.every((number, index) => number > (numbers[index - 1] ?? 0)),
		);
	});

	it("get lost on request, and the next read still has the change", async () => {
		const { google, api, got } = await watched();
		await got(1);
		const { body } = await api<Page>("GET", EVENTS);
		await google.loseNextReport();
		await google.addEvent(HOME, { id: "lost", ...NOON });
		await google.addEvent(HOME, { id: "heard", ...NOON });
		assert.equal((await got(2)).length, 2);
		assert.deepEqual(
			(await google.reports()).map(({ state, outcome }) => [state, outcome])[1],
			["exists", "Lost"],
		);
		const changes = await api<Page>(
			"GET",
			`${EVENTS}?syncToken=${body.nextSyncToken}`,
		);
		assert.equal(changes.body.items.length, 2);
	});

	it("run as long as asked, up to what Google allows, and then stop", async () => {
		const month = { params: { ttl: String(30 * 86_400) } };
		const { google, api, got, channel } = await watched(month);
		assert.equal(daysLeft(channel), 30);
		await google.limitReports(2 * 86_400);
		const short = await api<Record<string, string>>("POST", `${EVENTS}/watch`, {
			...WATCH,
			...month,
			id: "channel-2",
		});
		assert.equal(daysLeft(short.body), 2);
		await got(2);

		await google.passTime(3 * 86_400);
		await google.addEvent(HOME, { id: "later", ...NOON });
		const calls = await got(3);
		assert.equal(calls[2]?.headers["x-goog-channel-id"], "channel-1");
		assert.equal((await google.reports()).length, 3);
	});

	it("need an https address and an id of their own", async () => {
		const { google, api } = await watched();
		for (const body of [
			WATCH,
			{ ...WATCH, id: "2", address: "http://remit.example/" },
			{ ...WATCH, id: "3", type: "mail" },
			{ ...WATCH, id: "4", token: "t".repeat(257) },
			{ ...WATCH, id: "5".repeat(65) },
		]) {
			const { status } = await api("POST", `${EVENTS}/watch`, body);
			assert.equal(status, 400, JSON.stringify(body));
		}
		await api("POST", `${EVENTS}/watch`, {
			...WATCH,
			id: "6",
			address: "https://elsewhere.example/",
		});
		assert.equal((await google.reports()).at(-1)?.outcome, "NoRoute");
	});
});
