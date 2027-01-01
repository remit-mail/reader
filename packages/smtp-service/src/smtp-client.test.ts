import assert from "node:assert/strict";
import net from "node:net";
import { after, before, describe, it, mock } from "node:test";
import type { MailMessage } from "./message-builder.js";
import {
	directSmtpSocket,
	type SmtpConfig,
	SmtpConnectionError,
	type SmtpCredentials,
	StartTlsMissingError,
	sendMail,
	verifySmtpConnection,
} from "./smtp-client.js";
import {
	type FakeSmtp,
	type FakeSmtpOptions,
	loginsThatBreakOff,
	startFakeSmtp,
} from "./test-fake-smtp.js";

interface SocketRequest {
	host: string | undefined;
	port: string | number | undefined;
}

const configFor = (
	port: number,
	credentials: SmtpCredentials = { kind: "password", password: "secret" },
): SmtpConfig => ({
	host: "127.0.0.1",
	port,
	secure: false,
	startTls: false,
	user: "user@example.com",
	credentials,
	connectionTimeout: 2000,
	getSocket: directSmtpSocket,
});

const testMessage: MailMessage = {
	from: "user@example.com",
	to: ["recipient@example.com"],
	subject: "Subject",
	text: "Body",
	messageId: "<message@example.com>",
};

describe("sendMail", () => {
	const servers: FakeSmtp[] = [];
	const spawn = async (opts?: FakeSmtpOptions): Promise<FakeSmtp> => {
		const server = await startFakeSmtp(opts);
		servers.push(server);
		return server;
	};

	after(() => {
		for (const server of servers) {
			server.close();
		}
	});

	it("returns success with the SMTP response on delivery", async () => {
		const server = await spawn();
		const result = await sendMail(configFor(server.port), testMessage);

		assert.equal(result.success, true);
		assert.equal(result.isTransient, false);
		assert.ok(result.response);
	});

	it("talks to the server over the socket the host's factory opens", async () => {
		const server = await spawn();
		const requests: SocketRequest[] = [];
		const result = await sendMail(
			{
				...configFor(server.port),
				host: "smtp.invalid",
				port: 2525,
				getSocket: (request, callback) => {
					requests.push({ host: request.host, port: request.port });
					const connection = net.connect(server.port, "127.0.0.1", () =>
						callback(null, { connection }),
					);
				},
			},
			testMessage,
		);

		assert.equal(result.success, true);
		assert.deepEqual(requests, [{ host: "smtp.invalid", port: 2525 }]);
	});

	it("sends attachments through the transport", async () => {
		const server = await spawn();
		const result = await sendMail(configFor(server.port), {
			...testMessage,
			html: "<p>hi</p>",
			cc: ["cc@example.com"],
			bcc: ["bcc@example.com"],
			replyTo: "reply@example.com",
			inReplyTo: "<parent@example.com>",
			references: "<a@example.com> <b@example.com>",
			attachments: [
				{
					filename: "note.txt",
					content: Buffer.from("hello"),
					contentType: "text/plain",
					contentDisposition: "attachment",
				},
			],
		});

		assert.equal(result.success, true);
	});

	it("hands over the message as the server gets it", async () => {
		const smtp = await spawn();
		const heard: Buffer[] = [];

		await sendMail(
			configFor(smtp.port),
			{
				...testMessage,
				// Long enough to leave in pieces.
				text: ".One\ntwo\r\nthree\n".repeat(20_000),
			},
			(piece) => heard.push(piece),
		);

		const taken = smtp.received
			.join("")
			.replace(/\r\n\.\r\n$/, "\r\n")
			.replace(/^\.\./gm, ".");
		assert.ok(heard.length > 1);
		assert.ok(Buffer.concat(heard).equals(Buffer.from(taken)));
	});

	it("uses XOAUTH2 for access-token credentials", async () => {
		const server = await spawn();
		const result = await sendMail(
			configFor(server.port, { kind: "accessToken", accessToken: "token-abc" }),
			testMessage,
		);

		assert.equal(result.success, true);
		assert.ok(
			server.authCommands.some((command) => command.startsWith("AUTH XOAUTH2")),
			"expected an AUTH XOAUTH2 command",
		);
	});

	it("throws a classified auth error on a 535 AUTH rejection, in the server's words", async () => {
		// What Microsoft answers a tenant with SMTP AUTH switched off. Signing in
		// again never clears it, so the text has to survive classification for the
		// account card to say what actually has to change.
		const server = await spawn({
			authResponse:
				"535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Tenant\r\n",
		});

		await assert.rejects(
			sendMail(configFor(server.port), testMessage),
			(error: unknown) => {
				assert.ok(error instanceof SmtpConnectionError);
				assert.equal(error.kind, "auth");
				assert.match(error.message, /SmtpClientAuthentication is disabled/);
				return true;
			},
		);
	});

	for (const answer of [
		"454 4.7.0 Temporary authentication failure",
		"421 4.7.0 Too many connections, closing",
	]) {
		for (const credentials of [
			{ kind: "password", password: "secret" },
			{ kind: "accessToken", accessToken: "token-abc" },
		] as const) {
			it(`reads \`${answer}\` at a login with a ${credentials.kind} as a server that is away, before any of the message left`, async () => {
				const server = await spawn({ authResponse: `${answer}\r\n` });

				await assert.rejects(
					sendMail(configFor(server.port, credentials), testMessage),
					(error: unknown) => {
						assert.ok(error instanceof SmtpConnectionError);
						assert.equal(error.kind, "network");
						assert.equal(error.afterData, false);
						assert.ok(error.message.includes(answer));
						return true;
					},
				);
				assert.equal(server.authCommands.length, 1);
				assert.deepEqual(server.received, []);
			});
		}
	}

	it("treats a 5xx delivery rejection as a permanent failure", async () => {
		const server = await spawn({
			dataFinalResponse: "550 5.0.0 Rejected\r\n",
		});
		const result = await sendMail(configFor(server.port), testMessage);

		assert.equal(result.success, false);
		assert.equal(result.smtpCode, 550);
		assert.equal(result.isTransient, false);
		assert.ok(result.error);
	});

	it("treats a 4xx delivery rejection as a transient failure", async () => {
		const server = await spawn({
			dataFinalResponse: "451 4.3.0 Try again later\r\n",
		});
		const result = await sendMail(configFor(server.port), testMessage);

		assert.equal(result.success, false);
		assert.equal(result.smtpCode, 451);
		assert.equal(result.isTransient, true);
	});

	it("throws a network SmtpConnectionError before data when the server drops before the greeting", async () => {
		const server = await spawn({ dropBeforeGreeting: true });

		await assert.rejects(
			() => sendMail(configFor(server.port), testMessage),
			(error: unknown) =>
				error instanceof SmtpConnectionError &&
				error.kind === "network" &&
				!error.afterData,
		);
	});

	for (const answer of ["queued maybe", "650 queued", "354 go on"]) {
		it(`does not read \`${answer}\` to the whole message as a refusal`, async () => {
			const server = await spawn({ dataFinalResponse: `${answer}\r\n` });

			await assert.rejects(
				() => sendMail(configFor(server.port), testMessage),
				(error: unknown) =>
					error instanceof SmtpConnectionError && error.afterData,
			);
		});
	}

	it("reads a refused recipient as a refusal, before any of the message left", async () => {
		const server = await spawn({ rcptResponse: "550 5.1.1 No such user\r\n" });

		const result = await sendMail(configFor(server.port), testMessage);

		assert.equal(result.success, false);
		assert.equal(result.smtpCode, 550);
		assert.equal(server.received.length, 0);
	});

	for (const pipelining of [false, true]) {
		const how = pipelining
			? "several commands at once"
			: "one command at a time";
		const refusing = (answers: Record<string, string>) =>
			spawn({
				pipelining,
				rcptResponse: (line) =>
					Object.entries(answers).find(([name]) => line.includes(name))?.[1] ??
					"250 2.1.0 Ok\r\n",
			});
		const three = {
			...testMessage,
			to: ["ann@example.com"],
			cc: ["bob@example.com"],
			bcc: ["carol@example.com"],
		};

		for (const name of ["ann", "bob", "carol"]) {
			it(`sends to nobody when the server refuses ${name}, with ${how}`, async () => {
				const server = await refusing({ [name]: "550 5.1.1 No such user\r\n" });

				const result = await sendMail(configFor(server.port), three);

				assert.equal(result.success, false);
				assert.equal(result.smtpCode, 550);
				assert.equal(result.isTransient, false);
				assert.equal(
					result.error?.message,
					`The mail server refused ${name}@example.com (550 5.1.1 No such user), so this message was not sent to anybody. Correct or remove who was refused, then send this message again.`,
				);
				assert.deepEqual(server.received, []);
			});
		}

		it(`sends to nobody when the server refuses one for now, with ${how}`, async () => {
			const server = await refusing({ bob: "451 4.7.1 Try later\r\n" });

			const result = await sendMail(configFor(server.port), three);

			assert.equal(result.smtpCode, 451);
			assert.equal(result.isTransient, true);
			assert.equal(
				result.error?.message,
				"The mail server can't take mail for bob@example.com (451 4.7.1 Try later) right now, so this message was not sent to anybody. Send it again later.",
			);
			assert.deepEqual(server.received, []);
		});

		it(`says everybody who was refused, with ${how}`, async () => {
			const server = await refusing({
				ann: "451 4.7.1 Try later\r\n",
				carol: "550 5.1.1 No such user\r\n",
			});

			const result = await sendMail(configFor(server.port), three);

			assert.equal(result.smtpCode, 550);
			assert.equal(result.isTransient, false);
			assert.match(
				String(result.error?.message),
				/ann@example\.com \(451 .+\), carol@example\.com \(550 .+\)/,
			);
			assert.deepEqual(server.received, []);
		});

		it(`sends to all three when the server takes them, with ${how}`, async () => {
			const server = await refusing({});

			const result = await sendMail(configFor(server.port), three);

			assert.equal(result.success, true);
			assert.equal(server.mails.length, 1);
		});
	}

	for (const field of ["to", "cc", "bcc"] as const) {
		it(`sends to nobody when an address in ${field} can't be read`, async () => {
			const server = await spawn();

			const result = await sendMail(configFor(server.port), {
				...testMessage,
				[field]: ["ann@example.com bob@example.com", "carol@example.com"],
			});

			assert.equal(result.success, false);
			assert.match(
				String(result.error?.message),
				/"ann@example\.com bob@example\.com"/,
			);
			assert.deepEqual(server.authCommands, []);
		});
	}

	it("sends to nobody when nodemailer reads an address and then can't use its domain", async () => {
		const server = await spawn();

		const result = await sendMail(configFor(server.port), {
			...testMessage,
			to: ["mü@xn--l8.xn--lbe.com", "carol@example.com"],
		});

		assert.match(String(result.error?.message), /"mü@xn--l8\.xn--lbe\.com"/);
		assert.deepEqual(server.authCommands, []);
	});

	for (const from of ["ann", "ann@@example.com", '"Ann" <ann@exa mple.com>']) {
		it(`sends to nobody from ${from}, which can't be read`, async () => {
			const server = await spawn();

			const result = await sendMail(configFor(server.port), {
				...testMessage,
				from,
			});

			assert.equal(result.success, false);
			assert.ok(
				result.error?.message.startsWith(
					`Remit can't read the address of this account, "${from}"`,
				),
			);
			assert.deepEqual(server.authCommands, []);
		});
	}

	it("sends to every address in the forms people write them in", async () => {
		const recipients: string[] = [];
		const server = await spawn({
			onCommand: (line) => {
				const [, address] = /^RCPT TO:<(.+)>/.exec(line) ?? [];
				if (address) recipients.push(address);
				return false;
			},
		});

		const result = await sendMail(configFor(server.port), {
			...testMessage,
			to: ['"Hopper, Ann" <ann@example.com>', "bob@example.com (Bob)", ""],
			cc: ["carol@example.com, Dan <dan@example.com>", "Nobody:;"],
			bcc: ["erin@example.com <erin@example.com>"],
		});

		assert.equal(result.success, true);
		assert.deepEqual(
			recipients,
			["ann", "bob", "carol", "dan", "erin"].map((n) => `${n}@example.com`),
		);
	});

	it("waits before the end of the message, and ends it when it may", async () => {
		const server = await spawn();
		let before = "";

		const result = await sendMail(
			configFor(server.port),
			testMessage,
			undefined,
			async () => {
				while (!server.received.join("").includes("Body"))
					await new Promise((resolve) => setImmediate(resolve));
				before = server.received.join("");
			},
		);

		assert.equal(result.success, true);
		assert.doesNotMatch(before, /\r\n\.\r\n/);
		assert.match(server.received.join(""), /\r\n\.\r\n$/);
	});

	it("sends no end when it may not, and rejects with that reason", async () => {
		const server = await spawn();
		const reason = new Error("not any more");

		await assert.rejects(
			() =>
				sendMail(configFor(server.port), testMessage, undefined, () =>
					Promise.reject(reason),
				),
			(error: unknown) => error === reason,
		);

		assert.doesNotMatch(server.received.join(""), /\r\n\.\r\n/);
	});

	it("sends no end once the connection is gone, also when the answer comes later", async () => {
		const server = await spawn();
		let socket: net.Socket | undefined;
		let answer = () => {};

		await assert.rejects(
			() =>
				sendMail(
					{
						...configFor(server.port),
						getSocket: (_request, callback) => {
							const connection = net.connect(server.port, "127.0.0.1", () =>
								callback(null, { connection }),
							);
							socket = connection;
						},
					},
					testMessage,
					undefined,
					() => {
						socket?.destroy();
						return new Promise<void>((resolve) => {
							answer = resolve;
						});
					},
				),
			(error: unknown) =>
				error instanceof SmtpConnectionError && !error.afterData,
		);
		answer();
		await new Promise((resolve) => setImmediate(resolve));

		assert.doesNotMatch(server.received.join(""), /\r\n\.\r\n/);
	});

	it("marks a drop after the whole message was written as after data", async () => {
		const server = await spawn({ dropAfterData: true });

		await assert.rejects(
			() => sendMail(configFor(server.port), testMessage),
			(error: unknown) =>
				error instanceof SmtpConnectionError &&
				error.kind === "network" &&
				error.afterData,
		);
	});

	it("ends however a login breaks off, before any of the message left", async () => {
		await Promise.all(
			[
				{ kind: "password", password: "secret" } as const,
				{ kind: "accessToken", accessToken: "token-abc" } as const,
			].flatMap((credentials) =>
				loginsThatBreakOff().map(async ({ options }) => {
					const server = await spawn(options);
					await assert.rejects(
						() => sendMail(configFor(server.port, credentials), testMessage),
						(error: unknown) =>
							error instanceof SmtpConnectionError && !error.afterData,
					);
					assert.deepEqual(server.received, []);
				}),
			),
		);
	});

	it("reads a token that is refused after a challenge as refused, with the server's words", async () => {
		const answers = ["334 e30=\r\n", "535 5.7.8 Not accepted\r\n"];
		const server = await spawn({
			onCommand: (line, socket) => {
				if (line.startsWith("EHLO")) return false;
				const answer = answers.shift() ?? "";
				answers.length > 0 ? socket.write(answer) : socket.end(answer);
				return true;
			},
		});

		await assert.rejects(
			() =>
				sendMail(
					configFor(server.port, {
						kind: "accessToken",
						accessToken: "token-abc",
					}),
					testMessage,
				),
			(error: unknown) =>
				error instanceof SmtpConnectionError &&
				error.kind === "auth" &&
				error.message.includes("535 5.7.8 Not accepted"),
		);
	});

	describe("with a clock of its own", () => {
		// One for all of these: a socket of an earlier test still clears its timer.
		const { timers } = mock;
		let now = 0;
		before(() => {
			timers.enable({ apis: ["setTimeout"] });
			mock.method(performance, "now", () => now);
		});
		after(() => mock.reset());
		const pass = (ms: number) => {
			now += ms;
			timers.tick(ms);
		};
		const minutes = (count: number) => pass(count * 60_000);

		for (const [what, command, limit] of [
			["a login", "AUTH", 2],
			["a send", "DATA", 25],
		] as const) {
			it(`ends ${what} when its time is over`, async () => {
				const server = await spawn({
					onCommand: (line) => {
						if (!line.startsWith(command)) return false;
						minutes(limit);
						return true;
					},
				});

				await assert.rejects(
					() => sendMail(configFor(server.port), testMessage),
					(error: unknown) =>
						error instanceof SmtpConnectionError &&
						error.kind === "network" &&
						!error.afterData,
				);
			});
		}

		it("lets a slow server take minutes for every answer, and half an hour for a large message", async () => {
			const server = await spawn({
				onCommand: (line) => {
					if (/^(MAIL|RCPT|DATA)/.test(line)) minutes(4);
					return false;
				},
				beforeFinalResponse: async () => minutes(4),
			});

			const result = await sendMail(
				configFor(server.port),
				{
					...testMessage,
					text: "A line of a long letter.\n".repeat(80_000),
				},
				// Half an hour in all: a second for each KB.
				(piece) => pass(piece.length),
			);

			assert.equal(result.success, true);
			assert.equal(server.mails.length, 1);
		});
	});
});

describe("a required STARTTLS", () => {
	const attempt = async (answers: Record<string, string | undefined>) => {
		const server = await startFakeSmtp({
			onCommand: (line, socket) => {
				const answer = answers[line.trim().split(" ")[0]];
				if (answer) socket.write(`${answer}\r\n`);
				return answer !== undefined;
			},
		});
		const config = { ...configFor(server.port), startTls: true };
		const error: unknown = await sendMail(config, testMessage).catch(
			(failure) => failure,
		);
		server.close();
		assert.ok(error instanceof SmtpConnectionError);
		assert.equal(error.afterData, false);
		assert.deepEqual([server.authCommands, server.received], [[], []]);
		return error;
	};

	it("stops before the login when the server has none", async () => {
		for (const answers of [
			{},
			{ EHLO: "500 unrecognized" },
			{ EHLO: "502 not implemented" },
		]) {
			const error = await attempt(answers);
			assert.ok(error instanceof StartTlsMissingError);
			assert.match(error.message, /doesn't offer STARTTLS/);
		}
	});

	it("can pass later when the server can't do it right now", async () => {
		const error = await attempt({ STARTTLS: "454 4.7.0 Not now" });
		assert.ok(!(error instanceof StartTlsMissingError));
		assert.match(error.message, /right now: 454 4\.7\.0 Not now$/);
	});
});

describe("verifySmtpConnection", () => {
	const servers: FakeSmtp[] = [];
	const spawn = async (opts?: FakeSmtpOptions): Promise<FakeSmtp> => {
		const server = await startFakeSmtp(opts);
		servers.push(server);
		return server;
	};

	after(() => {
		for (const server of servers) {
			server.close();
		}
	});

	it("succeeds when the server accepts the login", async () => {
		const server = await spawn();

		const result = await verifySmtpConnection(configFor(server.port));

		assert.deepEqual(result, { success: true });
	});

	it("reports a rejected login as an authentication failure", async () => {
		const server = await spawn({
			authResponse: "535 5.7.8 Authentication credentials invalid\r\n",
		});

		const result = await verifySmtpConnection(configFor(server.port));

		assert.deepEqual(result, {
			success: false,
			error:
				"SMTP authentication failed: 535 5.7.8 Authentication credentials invalid",
		});
	});
});
