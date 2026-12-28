import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { after, describe, it } from "node:test";
import { ImapFlowConnection } from "./imapflow-connection.js";
import { nodeTransport } from "./node-transport.js";
import {
	MailConnectionError,
	MoveBrokenOffError,
	OtherMailMarkedError,
} from "./types.js";

const servers: Server[] = [];
const sockets: Socket[] = [];

after(() => {
	for (const socket of sockets) socket.destroy();
	for (const server of servers) server.close();
});

const inSet = (set: string, uid: number): boolean =>
	set.split(",").some((part) => {
		const [from, to = from] = part.split(":");
		return uid >= Number(from) && (to === "*" || uid <= Number(to));
	});

/**
 * A mail server that erases as RFC 3501 says: EXPUNGE takes everything marked
 * \Deleted, and so does CLOSE, unless the folder was opened with EXAMINE.
 */
const mailServer = async (extensions: string, marked: number[] = []) => {
	const folders: Record<string, Set<number>> = {
		INBOX: new Set([1, 2, 3]),
		Other: new Set(),
	};
	const deleted = new Set(marked);
	const seen: string[] = [];
	const state = {
		folders,
		deleted,
		seen,
		afterCopy: () => {},
		hangsUpOn: "",
		refuses: "",
	};
	const inbox = folders.INBOX as Set<number>;
	let writable = false;
	// A session knows the marks of others from its last SELECT or NOOP.
	let known = new Set<number>();

	const expunge = (among: (uid: number) => boolean) => {
		for (const uid of [...inbox]) {
			if (deleted.has(uid) && among(uid)) inbox.delete(uid);
		}
	};
	const answer = (command: string, args: string): string[] => {
		const [set = "", rest = ""] = args.split(/ (.*)/);
		switch (command) {
			case "CAPABILITY":
				return [`* CAPABILITY IMAP4rev1 ${extensions}`];
			case "SELECT":
			case "EXAMINE":
				writable = command === "SELECT";
				known = new Set(deleted);
				return [
					`* ${inbox.size} EXISTS`,
					"* OK [UIDVALIDITY 7] ok",
					"* OK [UIDNEXT 9] ok",
				];
			case "NOOP":
				known = new Set(deleted);
				return [];
			case "UID SEARCH": {
				const wanted = /UID (\S+)/.exec(args)?.[1];
				const found = [...inbox].filter((uid) =>
					wanted
						? inSet(wanted, uid)
						: !/\bDELETED/.test(args) || known.has(uid),
				);
				return [`* SEARCH ${found.join(" ")}`];
			}
			case "UID STORE":
				for (const uid of inbox) if (inSet(set, uid)) deleted.add(uid);
				return [];
			case "UID COPY":
				if (!folders[rest]) return ["NO"];
				for (const uid of inbox) if (inSet(set, uid)) folders[rest].add(uid);
				state.afterCopy();
				return [];
			case "UID MOVE":
				return ["NO"];
			case "UID EXPUNGE":
				expunge((uid) => inSet(set, uid));
				return [];
			case "EXPUNGE":
				expunge(() => true);
				return [];
			case "CLOSE":
				if (writable) expunge(() => true);
				return [];
			default:
				return [];
		}
	};

	const server = createServer((socket) => {
		sockets.push(socket);
		socket.on("error", () => {});
		socket.write("* OK ready\r\n");
		let buffered = "";
		socket.on("data", (chunk) => {
			const lines = (buffered + chunk.toString()).split("\r\n");
			buffered = lines.pop() ?? "";
			for (const line of lines) {
				const [, tag, command = "", args = ""] =
					/^(\S+) ((?:UID )?\S+) ?(.*)$/i.exec(line) ?? [];
				seen.push(command.toUpperCase());
				if (command.toUpperCase() === state.hangsUpOn) {
					socket.destroy();
					return;
				}
				const lines =
					command.toUpperCase() === state.refuses
						? ["NO"]
						: answer(command.toUpperCase(), args);
				const isRefused = lines[0] === "NO";
				for (const text of isRefused ? [] : lines) socket.write(`${text}\r\n`);
				socket.write(`${tag} ${isRefused ? "NO" : "OK"} done\r\n`);
			}
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const address = server.address();
	const connection = new ImapFlowConnection({
		host: "127.0.0.1",
		port: typeof address === "object" && address ? address.port : 0,
		user: "alice@example.com",
		credentials: { kind: "password", password: "s3cr3t" },
		tls: false,
		startTls: false,
		transport: nodeTransport(),
	});
	await connection.connect();
	await connection.openBox("INBOX", false);
	return { connection, ...state, state, inbox };
};

describe("erasing on a server without UIDPLUS", () => {
	it("erases nothing while other mail in the folder is marked as deleted", async () => {
		const { connection, inbox, deleted } = await mailServer("MOVE", [2]);

		await assert.rejects(connection.deleteMessages([1]), OtherMailMarkedError);

		assert.deepEqual([...inbox], [1, 2, 3]);
		assert.deepEqual([...deleted], [2]);
	});

	it("erases the mail when nothing else is marked", async () => {
		const { connection, inbox } = await mailServer("MOVE", [1]);

		assert.deepEqual((await connection.deleteMessages([1])).erased, [1]);

		assert.deepEqual([...inbox], [2, 3]);
	});

	it("moves nothing by copy and erase while other mail is marked as deleted", async () => {
		const { connection, inbox, folders } = await mailServer("", [2]);

		const { uidMap } = await connection.moveMessages([1], "Other");

		assert.equal(uidMap.size, 0);
		assert.deepEqual([...inbox], [1, 2, 3]);
		assert.deepEqual([...(folders.Other ?? [])], []);
	});

	it("moves nothing when other mail was marked after the folder was opened", async () => {
		const { connection, inbox, deleted } = await mailServer("");
		deleted.add(2);

		const { uidMap } = await connection.moveMessages([1], "Other");

		assert.equal(uidMap.size, 0);
		assert.deepEqual([...inbox], [1, 2, 3]);
	});
});

describe("erasing on a server with UIDPLUS", () => {
	it("erases its own mail and leaves the other marked mail", async () => {
		const { connection, inbox } = await mailServer("UIDPLUS MOVE", [2]);

		assert.deepEqual((await connection.deleteMessages([1])).erased, [1]);

		assert.deepEqual([...inbox], [2, 3]);
	});
});

const ALL = ["1:3"] as const;

describe("leaving a folder", () => {
	it("moves nothing by copy and erase while other mail is marked as deleted", async () => {
		const { connection, inbox, folders } = await mailServer("", [3]);

		await assert.rejects(
			connection.moveOut(["1:2"], "Other"),
			OtherMailMarkedError,
		);

		assert.deepEqual([...inbox], [1, 2, 3]);
		assert.deepEqual([...(folders.Other ?? [])], []);
	});

	it("erases a range and leaves the mail after it", async () => {
		const { connection, inbox } = await mailServer("UIDPLUS");

		await connection.deleteMessages(["1:2"]);

		assert.deepEqual([...inbox], [3]);
	});

	it("keeps mail that arrives while all mail is moved on a server without MOVE", async () => {
		const { connection, state, inbox, folders } = await mailServer("UIDPLUS");
		state.afterCopy = () => inbox.add(4);

		await connection.moveOut(ALL, "Other");

		assert.deepEqual([...(folders.Other ?? [])], [1, 2, 3]);
		assert.deepEqual([...inbox], [4]);
	});

	it("says that the server refused to move all mail", async () => {
		const { connection } = await mailServer("UIDPLUS MOVE");

		assert.equal(await connection.moveOut(ALL, "Other"), false);
	});

	it("says so too on a server without MOVE", async () => {
		const { connection, inbox } = await mailServer("UIDPLUS");

		assert.equal(await connection.moveOut(ALL, "Missing"), false);

		assert.deepEqual([...inbox], [1, 2, 3]);
	});

	it("throws when the connection is lost while all mail is moved", async () => {
		const { connection, state } = await mailServer("UIDPLUS MOVE");
		state.hangsUpOn = "UID MOVE";

		await assert.rejects(connection.moveOut(ALL, "Other"), MailConnectionError);
	});

	for (const step of ["UID COPY", "UID STORE", "UID EXPUNGE"]) {
		it(`says that a move without MOVE broke off when the connection is lost at ${step}`, async () => {
			const { connection, state } = await mailServer("UIDPLUS");
			state.hangsUpOn = step;

			await assert.rejects(
				connection.moveOut(ALL, "Other"),
				MoveBrokenOffError,
			);
		});
	}

	for (const step of ["UID STORE", "UID EXPUNGE"]) {
		it(`says so too when the server copied the mail and refuses ${step}`, async () => {
			for (const move of [
				(c: ImapFlowConnection) => c.moveOut(ALL, "Other"),
				(c: ImapFlowConnection) => c.moveMessages([1, 2, 3], "Other"),
			]) {
				const { connection, state, folders } = await mailServer("UIDPLUS");
				state.refuses = step;

				await assert.rejects(move(connection), MoveBrokenOffError);

				assert.deepEqual([...(folders.Other ?? [])], [1, 2, 3]);
			}
		});
	}

	for (const [what, leave] of [
		["closed", (c: ImapFlowConnection) => c.closeBox()],
		["renamed", (c: ImapFlowConnection) => c.renameMailbox("INBOX", "Old")],
	] as const) {
		it(`keeps mail marked as deleted when the open folder is ${what}`, async () => {
			const { connection, inbox, seen } = await mailServer("UIDPLUS", [2]);

			await leave(connection);

			assert.ok(seen.includes("CLOSE"));
			assert.deepEqual([...inbox], [1, 2, 3]);
		});
	}
});
