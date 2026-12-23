import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	createJsonLogger,
	type LogBindings,
	logger,
	setLogger,
} from "@remit/logger";
import { testApiConfig } from "./config/test-config.js";
import { type AccessLine, serveApi } from "./serve.js";

const served = serveApi({
	handlers: {
		CalendarOperations_listCalendars: async () => {
			logger.warn("handler warning");
			throw new Error("handler failure");
		},
	},
	publicHandlers: {},
});

let lines: LogBindings[];

const messagesOf = async (accessLine?: AccessLine): Promise<unknown[]> => {
	const response = await served.handleFetch(
		new Request("https://reader.test/calendars"),
		{
			config: testApiConfig(),
			accessLine,
			client: async () => ({}) as never,
			identity: async () => ({
				kind: "user",
				accountConfigId: "config",
				sub: "subject",
				email: "reader@example.com",
			}),
			operator: async () => false,
			peopleDirectory: async () => null,
		},
		"serve-test",
	);
	assert.equal(response.status, 500);
	return lines.map((line) => line.msg);
};

describe("the lines a request leaves", () => {
	beforeEach(() => {
		lines = [];
		setLogger(
			createJsonLogger({
				level: "debug",
				write: (line) => lines.push(JSON.parse(line)),
			}),
		);
	});

	afterEach(() => {
		setLogger(createJsonLogger());
	});

	it("mark its start and end when the host says nothing", async () => {
		assert.deepEqual(await messagesOf(), [
			"Request received",
			"handler warning",
			"Unhandled Error",
			"response",
			"Request completed",
		]);
	});

	it("are only its warnings and errors when the host writes the access line", async () => {
		assert.deepEqual(await messagesOf("Host"), [
			"handler warning",
			"Unhandled Error",
		]);
	});
});
