import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { after, describe, it } from "node:test";
import { contentHashOf } from "./content-hash.js";
import { servedHashOf } from "./identify-sightings.js";
import { ImapFlowConnection } from "./imapflow-connection.js";
import { nodeTransport } from "./node-transport.js";
import { eml } from "./test-helpers/fake-imap.js";

const MIB = 1024 * 1024;
const MAIL = eml({}, "a".repeat(20 * MIB));

const servers: Server[] = [];
const sockets: Socket[] = [];

after(() => {
	for (const socket of sockets) socket.destroy();
	for (const server of servers) server.close();
});

/** A server with one mail, that counts the body bytes it was made to send. */
const serve = async (mail: Buffer, options: { ignoresRange: boolean }) => {
	const sent = { bodyBytes: 0 };
	const header = mail.subarray(0, mail.indexOf("\r\n\r\n") + 4);
	const answers: Record<string, string> = {
		CAPABILITY: "* CAPABILITY IMAP4rev1\r\n",
		NAMESPACE: '* NAMESPACE (("" "/")) NIL NIL\r\n',
		LIST: '* LIST () "/" INBOX\r\n',
		EXAMINE: "* 1 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 2] ok\r\n",
	};
	const fetch = (socket: Socket, line: string) => {
		const [, section, start, length] =
			/BODY\.PEEK\[(\w*)\]<(\d+)\.(\d+)>/.exec(line) ?? [];
		const whole = section === "HEADER" ? header : mail;
		const from = Number(start);
		const part = options.ignoresRange
			? whole
			: whole.subarray(from, from + Number(length));
		if (section === "") sent.bodyBytes += part.length;
		const origin = options.ignoresRange ? "" : `<${start}>`;
		socket.write(
			`* 1 FETCH (UID 1 RFC822.SIZE ${mail.length} BODY[${section}]${origin} {${part.length}}\r\n`,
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
				if (verb === "UID" && subcommand === "FETCH") fetch(socket, line);
				else socket.write(answers[verb] ?? "");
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
	const connection = new ImapFlowConnection({
		host: "127.0.0.1",
		port: address.port,
		user: "me@example.com",
		credentials: { kind: "password", password: "test" },
		tls: false,
		transport: nodeTransport(),
	});
	await connection.connect();
	await connection.openBox("INBOX", true);
	return { connection, sent };
};

describe("ImapFlowConnection.streamMessageBody", () => {
	it("asks for the rest of a mail only as it is read", async () => {
		const { connection, sent } = await serve(MAIL, { ignoresRange: false });

		const body = await connection.streamMessageBody(1);
		assert.ok(body !== null && body !== "OnlyWhole");
		let read = 0;
		let mostHeld = 0;
		for await (const piece of body) {
			mostHeld = Math.max(mostHeld, sent.bodyBytes - read);
			read += piece.length;
		}

		assert.equal(read, MAIL.length);
		assert.ok(mostHeld <= 4 * MIB, `${mostHeld} bytes were held`);
	});

	it("gives a mail in pieces the hash of the whole mail", async () => {
		const { connection } = await serve(MAIL, { ignoresRange: false });

		assert.deepEqual(await servedHashOf(connection, 1), {
			kind: "Hash",
			hash: contentHashOf(MAIL),
		});
	});

	it("never asks for a large mail when the server ignores the range", async () => {
		const { connection, sent } = await serve(MAIL, { ignoresRange: true });

		assert.equal(await connection.streamMessageBody(1), "OnlyWhole");
		assert.equal(sent.bodyBytes, 0);
	});

	// Exactly one piece looks to imapflow like the first of many, and a server that
	// ignores the range then sends the same mail again and again.
	it("never asks such a server for a mail as large as one piece", async () => {
		const mail = eml({}, "a".repeat(MIB - eml({}, "").length));
		assert.equal(mail.length, MIB);
		const { connection } = await serve(mail, { ignoresRange: true });

		assert.equal(await connection.streamMessageBody(1), "OnlyWhole");
	});

	it("still reads a small mail from a server that ignores the range", async () => {
		const mail = eml({}, "small");
		const { connection } = await serve(mail, { ignoresRange: true });

		assert.deepEqual(await servedHashOf(connection, 1), {
			kind: "Hash",
			hash: contentHashOf(mail),
		});
	});
});
