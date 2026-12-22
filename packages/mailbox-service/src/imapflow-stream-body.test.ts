import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { after, describe, it } from "node:test";
import { contentHashOf } from "./content-hash.js";
import { servedHashOf } from "./identify-sightings.js";
import { ImapFlowConnection } from "./imapflow-connection.js";
import { nodeTransport } from "./node-transport.js";
import { eml } from "./test-helpers/fake-imap.js";

const MIB = 1024 * 1024;
const LARGE = eml({}, "a".repeat(20 * MIB));
const SMALL = eml({}, "small");

const servers: Server[] = [];
const sockets: Socket[] = [];

after(() => {
	for (const socket of sockets) socket.destroy();
	for (const server of servers) server.close();
});

type KeepsRange = (section: string, start: number) => boolean;
const always: KeepsRange = () => true;
const never: KeepsRange = () => false;

/** A server with these mails, UID 1 first, and what crossed the wire to and from it. */
const serve = async (
	mails: Buffer[],
	keepsRange: KeepsRange,
	options: { logins: number } = { logins: Number.POSITIVE_INFINITY },
) => {
	let logins = 0;
	const sent = { bodyBytes: 0 };
	const answers: Record<string, string> = {
		CAPABILITY: "* CAPABILITY IMAP4rev1\r\n",
		NAMESPACE: '* NAMESPACE (("" "/")) NIL NIL\r\n',
		LIST: '* LIST () "/" INBOX\r\n',
		EXAMINE: `* ${mails.length} EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT ${mails.length + 1}] ok\r\n`,
		"UID SEARCH": "* SEARCH 1\r\n",
	};
	const fetch = (socket: Socket, line: string) => {
		const [, uid, section, start, length] =
			/UID FETCH (\d+) .*BODY\.PEEK\[(\w*)\]<(\d+)\.(\d+)>/.exec(line) ?? [];
		const mail = mails[Number(uid) - 1];
		const whole =
			section === "HEADER"
				? mail.subarray(0, mail.indexOf("\r\n\r\n") + 4)
				: mail;
		const from = Number(start);
		const keeps = keepsRange(section, from);
		const part = keeps ? whole.subarray(from, from + Number(length)) : whole;
		if (section === "") sent.bodyBytes += part.length;
		const origin = keeps ? `<${start}>` : "";
		socket.write(
			`* ${uid} FETCH (UID ${uid} RFC822.SIZE ${mail.length} BODY[${section}]${origin} {${part.length}}\r\n`,
		);
		socket.write(part);
		socket.write(")\r\n");
	};
	const server = createServer((socket) => {
		sockets.push(socket);
		socket.on("error", () => {});
		socket.write("* OK [CAPABILITY IMAP4rev1] ready\r\n");
		let buffered = "";
		socket.on("data", (chunk) => {
			const lines = (buffered + chunk.toString()).split("\r\n");
			buffered = lines.pop() ?? "";
			for (const line of lines) {
				const [tag, verb, subcommand] = line.toUpperCase().split(" ");
				if (verb === "LOGIN" && ++logins > options.logins) {
					socket.write(`${tag} NO [AUTHENTICATIONFAILED] expired\r\n`);
					continue;
				}
				if (verb === "UID" && subcommand === "FETCH") fetch(socket, line);
				else {
					const command = verb === "UID" ? `${verb} ${subcommand}` : verb;
					socket.write(answers[command] ?? "");
				}
				socket.write(`${tag} OK done\r\n`);
			}
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const { connect } = nodeTransport();
	const clients: Socket[] = [];
	const connection = new ImapFlowConnection({
		host: "127.0.0.1",
		port: address.port,
		user: "me@example.com",
		credentials: { kind: "password", password: "test" },
		tls: false,
		transport: {
			connect: (options, onConnect) => {
				const socket = connect(options, onConnect) as Socket;
				clients.push(socket);
				return socket;
			},
		},
	});
	await connection.connect();
	await connection.openBox("INBOX", true);
	const received = () =>
		clients.reduce((bytes, socket) => bytes + socket.bytesRead, 0);
	return { connection, clients, sent, received };
};

describe("ImapFlowConnection.streamMessageBody", () => {
	it("asks for the rest of a mail only as it is read", async () => {
		const { connection, sent } = await serve([LARGE], always);

		const body = await connection.streamMessageBody(1);
		assert.ok(body);
		let read = 0;
		let mostHeld = 0;
		for await (const piece of body) {
			mostHeld = Math.max(mostHeld, sent.bodyBytes - read);
			read += piece.length;
		}

		assert.equal(read, LARGE.length);
		assert.ok(mostHeld <= 4 * MIB, `${mostHeld} bytes were held`);
	});

	it("gives a mail in pieces the hash of the whole mail", async () => {
		const { connection } = await serve([LARGE], always);

		assert.deepEqual(await servedHashOf(connection, 1), {
			kind: "Hash",
			hash: contentHashOf(LARGE),
		});
	});

	const largeHeader = eml({ "X-Long": "a".repeat(20 * MIB) });
	for (const [server, mail, keepsRange] of [
		["ignores every range", LARGE, never],
		["ignores every range, for a mail with a large header", largeHeader, never],
		[
			"keeps to the range for the header alone",
			LARGE,
			(section) => section === "HEADER",
		],
		[
			"keeps to the range for the first piece alone",
			LARGE,
			(_, at) => at === 0,
		],
	] satisfies [string, Buffer, KeepsRange][]) {
		it(`refuses a large mail before it arrives from a server that ${server}`, async () => {
			const { connection, received } = await serve([mail, SMALL], keepsRange);

			assert.deepEqual(await servedHashOf(connection, 1), {
				kind: "Unreadable",
			});
			assert.ok(received() <= 4 * MIB, `${received()} bytes were received`);

			assert.deepEqual(await connection.search(["ALL"]), [1]);
			assert.deepEqual(await servedHashOf(connection, 2), {
				kind: "Hash",
				hash: contentHashOf(SMALL),
			});
		});
	}

	// Exactly one piece looks to imapflow like the first of many, and a server that
	// ignores the range then sends the same mail again and again.
	it("reads no mail as large as one piece from a server that ignores the range", async () => {
		const mail = eml({}, "a".repeat(MIB - eml({}, "").length));
		assert.equal(mail.length, MIB);
		const { connection } = await serve([mail], never);

		assert.deepEqual(await servedHashOf(connection, 1), { kind: "Unreadable" });
	});

	// An access token can expire while the connection it opened stays open. As a
	// login failure this would mark the account as one to connect again.
	it("closes for a retry with new credentials when the server refuses a second login", async () => {
		const { connection } = await serve([SMALL], always, { logins: 1 });

		await assert.rejects(connection.streamMessageBody(1), {
			name: "MailConnectionError",
			kind: "network",
		});
		assert.equal(connection.isConnected, false);
	});

	it("closes the connection it reads bodies on with its own", async () => {
		const { connection, clients } = await serve([SMALL], always);
		await servedHashOf(connection, 1);
		assert.equal(clients.length, 2);

		await connection.disconnect();

		assert.deepEqual(
			clients.map((socket) => socket.destroyed),
			[true, true],
		);
	});
});
