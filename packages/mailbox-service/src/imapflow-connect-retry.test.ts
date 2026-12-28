import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { after, describe, it } from "node:test";
import type { ImapTransport } from "imapflow";
import { ImapFlowConnection } from "./imapflow-connection.js";
import { nodeTransport } from "./node-transport.js";
import {
	MailConnectionError,
	type MailCredentials,
	RefusedForNowError,
} from "./types.js";

const servers: Server[] = [];
const sockets: Socket[] = [];

after(() => {
	for (const socket of sockets) socket.destroy();
	for (const server of servers) server.close();
});

const listen = (server: Server): Promise<number> =>
	new Promise((resolve) => {
		servers.push(server);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			resolve(typeof address === "object" && address ? address.port : 0);
		});
	});

/** Each answer is the server's reply to one command, `TAG` standing for its tag. */
const imapServer = async (
	answers: Record<string, string>,
	greeting = "OK [CAPABILITY IMAP4rev1 SASL-IR AUTH=XOAUTH2] ready",
) => {
	const state = { connections: 0, commands: [] as string[] };
	const server = createServer((socket) => {
		state.connections++;
		sockets.push(socket);
		socket.write(`* ${greeting}\r\n`);
		let buffered = "";
		socket.on("data", (chunk) => {
			buffered += chunk.toString();
			let end = buffered.indexOf("\r\n");
			while (end !== -1) {
				const line = buffered.slice(0, end);
				buffered = buffered.slice(end + 2);
				const [tag, command] = line.split(" ");
				const verb = command?.toUpperCase() ?? "";
				state.commands.push(verb);
				if (verb === "CAPABILITY") {
					socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
				} else if (verb === "LOGOUT") {
					socket.end(`* BYE\r\n${tag} OK bye\r\n`);
				} else {
					const answer = answers[verb] ?? "TAG BAD unknown";
					socket.write(`${answer.replace("TAG", tag)}\r\n`);
				}
				end = buffered.indexOf("\r\n");
			}
		});
		socket.on("error", () => {});
	});
	return { port: await listen(server), state };
};

const refusingLogin = (refusal: string) =>
	imapServer({ LOGIN: `TAG NO [AUTHENTICATIONFAILED] ${refusal}` });

const closedPort = async (): Promise<number> => {
	const server = createServer();
	const port = await listen(server);
	await new Promise((resolve) => server.close(resolve));
	return port;
};

const connectionTo = (
	port: number,
	transport: ImapTransport = nodeTransport(),
	credentials: MailCredentials = { kind: "password", password: "s3cr3t" },
	startTls = false,
) =>
	new ImapFlowConnection({
		host: "127.0.0.1",
		port,
		user: "alice@example.com",
		credentials,
		tls: false,
		startTls,
		transport,
	});

const connectTo = (port: number, transport?: ImapTransport) =>
	connectionTo(port, transport).connect();

const recordingTransport = (
	opened: { host: string; port: number; secure: boolean }[],
): ImapTransport => {
	const node = nodeTransport();
	return {
		...node,
		connect: (options, onConnect) => {
			opened.push({
				host: options.host,
				port: options.port,
				secure: options.secure,
			});
			return node.connect(options, onConnect);
		},
	};
};

describe("ImapFlowConnection.connect() retry policy", () => {
	it("retries a refused connection, then names the endpoint in a network error", async () => {
		const port = await closedPort();

		await assert.rejects(connectTo(port), (error: unknown) => {
			assert.ok(error instanceof MailConnectionError);
			assert.equal(error.kind, "network");
			assert.match(error.message, new RegExp(`127\\.0\\.0\\.1:${port}`));
			return true;
		});
	});

	for (const [credentials, verb] of [
		[{ kind: "password", password: "s3cr3t" }, "LOGIN"],
		[{ kind: "accessToken", accessToken: "token-abc" }, "AUTHENTICATE"],
	] as const) {
		for (const [refusal, kind] of [
			["[UNAVAILABLE] Temporary authentication failure", "network"],
			["[AUTHENTICATIONFAILED] Invalid credentials", "auth"],
			["Not today", "auth"],
		] as const) {
			it(`reads NO ${refusal} to ${verb} as ${kind}, and leaves the next try to the queue`, async () => {
				const { port, state } = await imapServer({
					[verb]: `TAG NO ${refusal}`,
				});

				await assert.rejects(
					connectionTo(port, undefined, credentials).connect(),
					(error: unknown) => {
						assert.ok(error instanceof MailConnectionError);
						assert.equal(error.kind, kind);
						assert.ok(!(error instanceof RefusedForNowError));
						assert.ok(error.message.endsWith(refusal.replace(/^\[.*\] /, "")));
						return true;
					},
				);
				assert.equal(state.connections, 1);
			});
		}

		for (const refusal of [
			"TAG NO [LIMIT] Too many connections",
			"TAG NO [OVERQUOTA] Account exceeded command or bandwidth limits.",
			"TAG NO Account exceeded command or bandwidth limits. (Failure)",
			"TAG BAD Account exceeded bandwidth limits. (Failure)",
			"TAG NO [ALERT] Too many simultaneous connections. (Failure)",
			"* BYE [OVERQUOTA] Account exceeded command or bandwidth limits.",
		]) {
			it(`reads ${refusal} to ${verb} as a refusal for now, not of the credentials`, async () => {
				const { port, state } = await imapServer({ [verb]: refusal });

				await assert.rejects(
					connectionTo(port, undefined, credentials).connect(),
					(error: unknown) => {
						assert.ok(error instanceof RefusedForNowError);
						assert.equal(error.kind, "network");
						// The app reads these words as a wrong password.
						assert.doesNotMatch(error.message, /auth|login|credential|535/i);
						return true;
					},
				);
				assert.equal(state.connections, 1);
			});
		}
	}

	for (const greeting of [
		undefined,
		"PREAUTH ready",
		"OK [CAPABILITY IMAP4rev1 STARTTLS] ready",
	]) {
		it(`stops before the login, and doesn't ask again, without a required STARTTLS (${greeting ?? "OK"})`, async () => {
			const { port, state } = await imapServer(
				{ STARTTLS: "TAG NO not now" },
				greeting,
			);

			await assert.rejects(
				connectionTo(port, undefined, undefined, true).connect(),
				(error: unknown) => {
					assert.ok(error instanceof MailConnectionError);
					assert.equal(error.kind, "network");
					assert.match(
						error.message,
						/doesn't offer STARTTLS, or can't use it right now/,
					);
					return true;
				},
			);
			assert.equal(state.connections, 1);
			assert.ok(!state.commands.includes("LOGIN"));
		});
	}

	it("opens the session through the transport the host configured", async () => {
		const { port, state } = await refusingLogin("LOGIN failed.");
		const opened: { host: string; port: number; secure: boolean }[] = [];

		await assert.rejects(
			connectTo(port, recordingTransport(opened)),
			MailConnectionError,
		);

		assert.deepEqual(opened, [{ host: "127.0.0.1", port, secure: false }]);
		assert.equal(state.connections, 1);
	});
});

describe("ImapFlowConnection in a session that the server refuses for now", () => {
	const LIMIT = "Account exceeded command or bandwidth limits.";
	const openInbox = async (answers: Record<string, string>) => {
		const { port, state } = await imapServer({
			LOGIN: "TAG OK [CAPABILITY IMAP4rev1 MOVE UIDPLUS] done",
			LIST: '* LIST () "/" INBOX\r\nTAG OK done',
			SELECT: "* 1 EXISTS\r\n* OK [UIDVALIDITY 7] ok\r\nTAG OK done",
			...answers,
		});
		const connection = connectionTo(port);
		await connection.connect();
		await connection.openBox("INBOX", false);
		return { connection, state };
	};

	for (const answer of [`TAG NO ${LIMIT}`, `* BYE [OVERQUOTA] ${LIMIT}`]) {
		for (const [name, run] of [
			["a search", (c: ImapFlowConnection) => c.search(["ALL"])],
			[
				"a read mark",
				(c: ImapFlowConnection) => c.changeFlag(1, "\\Seen", "add"),
			],
			["a move", (c: ImapFlowConnection) => c.moveMessages([1], "Archive")],
			["a mail", (c: ImapFlowConnection) => c.fetchMessageBody(1)],
		] as const) {
			it(`says so for ${name}, and sends no more (${answer})`, async () => {
				const { connection, state } = await openInbox({ UID: answer });

				await assert.rejects(run(connection), RefusedForNowError);

				assert.equal(connection.isConnected, false);
				await assert.rejects(connection.search(["ALL"]), RefusedForNowError);
				const asked = state.commands.filter((verb) => verb === "UID");
				assert.equal(asked.length, 1);
			});
		}
	}

	it("takes a full mailbox as an ordinary refusal", async () => {
		const { connection } = await openInbox({
			CREATE: "TAG NO [OVERQUOTA] The mailbox is full",
		});

		await assert.rejects(
			connection.createMailbox("Archive"),
			(error) => !(error instanceof RefusedForNowError),
		);
		assert.equal(connection.isConnected, true);
	});
});

describe("ImapFlowConnection.readFolderIdentity() on the open folder", () => {
	// imapflow resolves a NO with the second text, for any command.
	for (const refusal of [
		"not now",
		"Some of the requested messages no longer exist",
	]) {
		it(`fails before it asks for the counts when the server answers the refresh with NO ${refusal} (#1766)`, async () => {
			const { port, state } = await imapServer({
				LOGIN: "TAG OK done",
				LIST: '* LIST () "/" Old\r\nTAG OK done',
				EXAMINE:
					"* 0 EXISTS\r\n* OK [UIDVALIDITY 7] ok\r\nTAG OK [READ-ONLY] done",
				NOOP: `TAG NO ${refusal}`,
				STATUS: "* STATUS Old (MESSAGES 0 UIDVALIDITY 7)\r\nTAG OK done",
			});
			const connection = connectionTo(port);
			await connection.connect();
			await connection.openBox("Old");

			await assert.rejects(connection.readFolderIdentity("Old"));
			assert.ok(state.commands.includes("NOOP"));
			assert.ok(!state.commands.includes("STATUS"));
			// The connection still takes commands.
			await connection.openBox("Old", true, true);
		});
	}
});

describe("ImapFlowConnection.fetchMessages()", () => {
	it("reads the start of a long address list, and the mail after it", async () => {
		const people = Array.from(
			{ length: 4000 },
			(_, index) => `(NIL NIL "person${index}" "example.com")`,
		).join("");
		const row = (uid: number, to: string) =>
			`* ${uid} FETCH (UID ${uid} INTERNALDATE "02-Feb-2026 10:00:00 +0000" ENVELOPE (NIL "Lunch ${uid}" ((NIL NIL "carol" "example.com")) NIL NIL (${to}) NIL NIL NIL NIL))`;
		const { port } = await imapServer({
			LOGIN: "TAG OK done",
			LIST: "TAG OK done",
			EXAMINE: "* 2 EXISTS\r\n* OK [UIDVALIDITY 7]\r\nTAG OK done",
			UID: `${row(1, people)}\r\n${row(2, '(NIL NIL "dana" "example.com")')}\r\nTAG OK done`,
		});
		const connection = connectionTo(port);
		await connection.connect();
		await connection.openBox("INBOX");

		const [long, next] = await connection.fetchMessages([1, 2]);

		const read = long.envelope?.to?.length ?? 0;
		assert.ok(read > 500 && read < 4000, `${read} read`);
		assert.equal(long.envelope?.from?.[0].mailbox, "carol");
		assert.equal(long.areAddressesCut, true);
		assert.equal(next.envelope?.to?.[0].mailbox, "dana");
		assert.equal(next.areAddressesCut, undefined);
	});
});
