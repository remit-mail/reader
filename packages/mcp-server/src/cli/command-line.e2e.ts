// Signs the built command line in at the real connector, approves it as a person does, and
// ends the sign-in from both sides. Then it writes mail, and loses the connection while it
// sends. `just build` in packages/remit-cli makes the program.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import {
	createServer as createHttpServer,
	request as httpRequest,
} from "node:http";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	createAuth,
	openIdentityStore,
	resolveAuthConfig,
} from "@remit/auth-service";
import {
	type ConnectedApps,
	createConnectedApps,
} from "@remit/auth-service/connected-apps";
import { migrateSqlite, openSqlite } from "@remit/drizzle-service/sqlite";
import { FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import {
	messageAtUid,
	openStore,
	seedMailbox,
	seedMessage,
	storeBody,
	syncFolder,
} from "@remit/mailbox-service/test-helpers/test-store";
import { startFakeSmtp } from "@remit/smtp-service/test-fake-smtp";
import { createFilesystemStorageService } from "@remit/storage-service/filesystem";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const REMIT = join(
	REPO,
	process.env.REMIT_PROGRAM ?? "packages/remit-cli/target/release/remit",
);
const EMAIL = "owner@remit.test";
const PASSWORD = "correct horse battery staple";
/** All that a script gets to see of a question, because that can show a mail. */
const UNASKED = "Nothing was sent. Add --force to go on without a question.\n";

interface Outcome {
	code: number | null;
	stdout: string;
	stderr: string;
}

const home = mkdtempSync(join(tmpdir(), "remit-cli-"));
const config = join(home, ".config/remit");
const credentials = join(config, "credentials.json");
const databases = {
	app: join(home, "app.db"),
	mail: join(home, "mail.db"),
	search: join(home, "search.db"),
};
const storagePath = join(home, "storage");
const processes: ChildProcess[] = [];
let queuePort: number;
let backendPort: number;
let scriptToken: string;
let origin: string;
let cookie: string;
let userId: string;
let connectedApps: ConnectedApps;

const freePort = (): Promise<number> =>
	new Promise((resolve) => {
		const server = createServer().listen(0, () => {
			const address = server.address();
			assert.ok(typeof address === "object" && address);
			server.close(() => resolve(address.port));
		});
	});

const own = {
	PATH: process.env.PATH,
	HOME: home,
	XDG_CONFIG_HOME: join(home, ".config"),
	// Left out, it is the session of the user, which can have a keyring.
	DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null",
};

/** Runs the command line, and hands over what it says while it runs. */
const remit = (
	args: string[],
	{
		env = {},
		said,
		input = "",
	}: { env?: object; said?: (text: string) => void; input?: string } = {},
): Promise<Outcome> => {
	const child = spawn(REMIT, args, {
		env: { ...own, ...env },
		stdio: ["pipe", "pipe", "pipe"],
	});
	// The program can end without reading it.
	child.stdin.on("error", () => {}).end(input);
	const outcome: Outcome = { code: null, stdout: "", stderr: "" };
	child.stdout.on("data", (text) => {
		outcome.stdout += text;
	});
	child.stderr.on("data", (text) => {
		outcome.stderr += text;
		said?.(outcome.stderr);
	});
	return new Promise((resolve) => {
		child.on("close", (code) => resolve({ ...outcome, code }));
	});
};

const post = (path: string, fields: Record<string, string>) =>
	fetch(`${origin}${path}`, {
		method: "POST",
		headers: { origin, cookie },
		body: new URLSearchParams(fields),
		redirect: "manual",
	});

/** Runs the command line in a terminal, where a person types the answer. Linux only. */
const inTerminal = async (
	args: string[],
	answer: string,
	env: object = {},
): Promise<{ code: number | null; shown: string }> => {
	const command = [REMIT, ...args].join(" ");
	const child = spawn("script", ["-qec", command, "/dev/null"], {
		env: { ...own, ...env },
		stdio: ["pipe", "pipe", "inherit"],
	});
	let shown = "";
	child.stdout.on("data", (text) => {
		shown += text;
		if (shown.endsWith("[y/N] ")) child.stdin.write(`${answer}\n`);
	});
	const [code] = await once(child, "close");
	return { code, shown };
};

/** Signs in, and answers on the page as soon as the link is there. */
const login = async (
	args: string[],
	{ action = "approve", env = {} }: { action?: string; env?: object } = {},
): Promise<Outcome & { page: string }> => {
	let page: Promise<string> | undefined;
	const answer = async (link: string): Promise<string> => {
		const shown = await fetch(link, { headers: { cookie } });
		const user_code = new URL(link).searchParams.get("user_code") ?? "";
		const decided = await post("/device", { user_code, action });
		const outcome = await decided.text();
		assert.equal(decided.status, 200, outcome);
		const manage = `href="${process.env.PUBLIC_ORIGIN}/settings/connected-apps"`;
		assert.ok(outcome.includes(manage), outcome);
		return shown.text();
	};
	const outcome = await remit(["login", ...args], {
		env,
		said: (text) => {
			const link = /^ {2}(http\S+)\n/m.exec(text)?.[1];
			if (link) page ??= answer(link);
		},
	});
	assert.ok(page, outcome.stderr);
	return { ...outcome, page: await page };
};

/** How many apps the person sees as connected. */
const connected = async (): Promise<number> =>
	(await connectedApps.list(userId)).length;

before(async () => {
	const port = await freePort();
	origin = `http://localhost:${port}`;
	queuePort = await freePort();
	backendPort = await freePort();
	Object.assign(process.env, {
		MCP_BACKEND_ORIGIN: `http://localhost:${backendPort}`,
		BETTER_AUTH_JWKS_URL: `http://localhost:${backendPort}/api/auth/jwks`,
		SQLITE_APP_DB_PATH: databases.app,
		SQLITE_MAIL_DB_PATH: databases.mail,
		SQLITE_SEARCH_DB_PATH: databases.search,
		STORAGE_LOCAL_PATH: storagePath,
	});
	for (const [name, value] of Object.entries(process.env)) {
		if (name.startsWith("SQS_QUEUE_URL")) {
			process.env[name] = value
				?.replace(":9324", `:${queuePort}`)
				.replace("remit-local", "remit-smtp");
		}
	}
	for (const [name, sets] of Object.entries({
		app: ["app", "mcp"],
		mail: ["mail"],
		search: ["search"],
	})) {
		const database = openSqlite({
			filename: join(home, `${name}.db`),
			mode: "create",
		});
		for (const set of sets) {
			migrateSqlite(database, {
				migrationsFolder: join(REPO, "deploy/vps/migrations-sqlite", set),
				migrationsTable: `__drizzle_migrations_${set}`,
			});
		}
		database.close();
	}
	const store = await openIdentityStore(join(home, "app.db"));
	const auth = await createAuth(
		{ ...resolveAuthConfig(), selfSignUpEnabled: true, signInEnabled: true },
		store,
	);
	const { user } = await auth.api.signUpEmail({
		body: { email: EMAIL, password: PASSWORD, name: "Owner" },
	});
	userId = user.id;
	connectedApps = createConnectedApps(store.db);
	const connector = spawn(
		process.execPath,
		["--import", "tsx", "src/main.ts"],
		{
			cwd: join(REPO, "packages/mcp-server"),
			env: {
				...process.env,
				MCP_PORT: String(port),
				MCP_PUBLIC_ORIGIN: origin,
				MCP_AUTH_SECRET: "only-for-this-test-0123456789abcdef",
				MCP_PAGE_ASSETS_DIR: join(REPO, "packages/mcp-server/dist/pages"),
			},
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	processes.push(connector);
	await new Promise<void>((resolve, reject) => {
		connector.stdout?.on("data", (text) => {
			if (String(text).includes("mcp server listening")) resolve();
		});
		connector.on("exit", (code) => reject(new Error(`It ended with ${code}`)));
	});
	const signedIn = await post("/login", { email: EMAIL, password: PASSWORD });
	assert.equal(signedIn.status, 302, await signedIn.text());
	cookie = signedIn.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ");
});

after(() => {
	// The worker would finish waiting for a job first.
	for (const running of processes) running.kill("SIGKILL");
	rmSync(home, { recursive: true, force: true });
});

// The server takes five new sign-ins a minute from one address, and these are five.

it("stays signed in until somebody disconnects it, and then says so", async () => {
	const first = await login([origin]);
	assert.equal(first.code, 0, first.stderr);
	assert.match(first.page, new RegExp(`remit on ${hostname()}`));
	assert.equal(statSync(config).mode & 0o777, 0o700);
	assert.equal(statSync(credentials).mode & 0o777, 0o600);

	// The new sign-in takes the place of the old one, on the server too.
	const second = await login([]);
	assert.equal(second.code, 0, second.stderr);
	assert.equal(await connected(), 1);
	const accounts = await remit(["accounts", "list", "--json"]);
	assert.equal(accounts.code, 0, accounts.stderr);
	assert.deepEqual(JSON.parse(accounts.stdout).accounts, []);
	assert.deepEqual(JSON.parse((await remit(["status", "--json"])).stdout), {
		server: origin,
		signedIn: true,
	});

	// A script whose token didn't arrive must not go on with the sign-in on this computer.
	const env = { REMIT_SERVER: "https://other.example.org" };
	const tokenless = await remit(["accounts", "list"], { env });
	assert.equal(tokenless.code, 1);
	assert.match(tokenless.stderr, /^REMIT_SERVER needs a token/);

	// The machine of a server knows the steps. Settings in a new folder hold no sign-in.
	for (const command of [
		["config", "export"],
		["sync", "start", EMAIL],
	]) {
		const signedOut = await remit(command, {
			env: {
				XDG_CONFIG_HOME: join(home, "nobody"),
				REMIT_SIGN_IN_STEPS: "Do this first.",
				REMIT_PASSWORD: "secret",
			},
		});
		assert.equal(signedOut.code, 1);
		assert.equal(signedOut.stdout, "");
		assert.match(
			signedOut.stderr,
			/^You aren't signed in\. Do this first\.\nREMIT_EMAIL and REMIT_PASSWORD/,
		);
	}

	// A script erases mail for good only with --force, which tells the server how many.
	const id = "a".repeat(25);
	const message = ["messages", "delete", "--message-ids", id, "--permanent"];
	const folder = ["folders", "delete", id, id, "--permanent"];
	for (const [command, answer] of [
		[message, /This erases 1 message .*failureCount is 1/s],
		[folder, /not found/i],
	] as const) {
		const asked = await remit(command);
		assert.equal(asked.code, 2);
		assert.equal(asked.stderr, UNASKED);
		const forced = await remit([...command, "--force"]);
		assert.equal(forced.code, 1);
		assert.match(forced.stderr, answer);
	}
	const piped = await remit(["messages", "delete", "--input", "-", "--force"], {
		input: JSON.stringify({ messageIds: [id], permanent: true }),
	});
	assert.match(piped.stderr, /confirmation is required/);

	// A mail is made first, and then sent by its id. The help offers nothing else.
	const mail = join(home, "mail.json");
	const input = { accountId: id, toAddresses: [EMAIL], sendImmediately: true };
	writeFileSync(mail, JSON.stringify(input));
	const create = ["drafts", "create"];
	const sent = await remit([...create, "--input", mail, "--force"]);
	assert.equal(sent.code, 1);
	assert.match(sent.stderr, /made as a draft first/);
	const help = await remit([...create, "--help"]);
	assert.doesNotMatch(help.stdout, /--send-immediately/);

	// It can say itself which account goes. An empty folder needs nothing.
	const removal = ["accounts", "delete", id, "--force"];
	const confirmed = await remit([...removal, "--confirmation", EMAIL]);
	const emptyFolder = await remit(["folders", "delete", id, id]);
	for (const { code, stderr } of [confirmed, emptyFolder]) {
		assert.equal(code, 1);
		assert.match(stderr, /not found/i);
	}

	// A person sees how many go, and types nothing but the answer.
	if (process.platform === "linux") {
		const refused = await inTerminal(message, "n");
		assert.match(refused.shown, /This erases 1 message from the mail server/);
		assert.match(refused.shown, /Nothing was sent/);
		const agreed = await inTerminal(message, "y");
		assert.match(agreed.shown, /failureCount is 1/);
		assert.equal(agreed.code, 1);
	}

	const { clientId } = JSON.parse(
		readFileSync(join(config, "config.json"), "utf8"),
	);
	await connectedApps.disconnect(userId, clientId);
	const refused = await remit(["accounts", "list"]);
	assert.equal(refused.code, 1);
	assert.match(
		refused.stderr,
		new RegExp(`Sign in again with: remit login ${origin}\n$`),
	);
	assert.equal((await remit(["logout"])).code, 0);
	assert.equal(existsSync(credentials), false);
	assert.equal((await remit(["logout"])).code, 0);
});

it("stops when the person refuses", async () => {
	const refused = await login([origin], { action: "deny" });
	assert.equal(refused.code, 1);
	assert.match(refused.stderr, /refused in the app/);
	assert.equal((await remit(["status"])).code, 1);
});

/** Signs in at a server that says to the first questions that they are too many. */
const loginWhileBusy = async (
	busyFor: number,
	expires_in: number,
): Promise<Outcome & { asked: number }> => {
	let asked = 0;
	const busy = createHttpServer((request, response) => {
		const here = `http://${request.headers.host}`;
		const answers: Record<string, object> = {
			"/.well-known/oauth-protected-resource/mcp/api": {
				resource: `${here}/mcp/api`,
				authorization_servers: [here],
				scopes_supported: ["mail:read"],
			},
			"/.well-known/oauth-authorization-server": {
				registration_endpoint: `${here}/register`,
				device_authorization_endpoint: `${here}/code`,
				token_endpoint: `${here}/token`,
				revocation_endpoint: `${here}/revoke`,
			},
			"/register": { client_id: "client" },
			"/code": {
				device_code: "device",
				user_code: "USER",
				verification_uri: `${here}/device`,
				verification_uri_complete: `${here}/device?user_code=USER`,
				expires_in,
				interval: 0,
			},
			"/token": { access_token: "made-up" },
		};
		if (request.url === "/token") asked += 1;
		const isBusy = request.url === "/token" && asked <= busyFor;
		response.writeHead(isBusy ? 429 : 200, {
			"content-type": "application/json",
		});
		response.end(
			JSON.stringify(
				isBusy ? { message: "Too many requests." } : answers[request.url ?? ""],
			),
		);
	});
	const port = await freePort();
	await once(busy.listen(port), "listening");
	const address = `http://localhost:${port}`;
	const outcome = await remit(["login", address, "--print"]);
	busy.close();
	return { ...outcome, asked };
};

it("goes on waiting when the server says that it asks too much", async () => {
	const printed = await loginWhileBusy(1, 1800);
	assert.equal(printed.code, 0, printed.stderr);
	assert.equal(printed.stdout, "made-up\n");
	assert.equal(printed.asked, 2);
});

it("stops when the code runs out and it only hears that it asks too much", async () => {
	const stopped = await loginWhileBusy(Number.POSITIVE_INFINITY, 1);
	assert.equal(stopped.code, 1);
	assert.match(stopped.stderr, /The code ran out/);
	assert.equal(stopped.asked, 2);
});

it("prints a token for a script, and keeps nothing", async () => {
	const printed = await login([origin, "--print"]);
	scriptToken = printed.stdout.trim();
	const env = { REMIT_TOKEN: scriptToken, REMIT_SERVER: origin };
	const listed = await remit(["calendars", "list", "--json"], { env });
	assert.equal(listed.code, 0, listed.stderr);
	assert.equal((await remit(["status"])).code, 1);
});

// CI starts a session bus with a keyring, and a Mac finds its own through the home folder.
// The other tests see neither, so there the token goes into a file.
const { DBUS_SESSION_BUS_ADDRESS, HOME } = process.env;
const isMac = process.platform === "darwin";
const hasKeyring = isMac || Boolean(DBUS_SESSION_BUS_ADDRESS);
const env = isMac ? { HOME } : hasKeyring ? { DBUS_SESSION_BUS_ADDRESS } : {};
it(`signs out on the server too, ${hasKeyring ? "with" : "without"} a keyring`, async () => {
	const before = await connected();
	await login([origin], { env });
	assert.equal(existsSync(credentials), !hasKeyring);
	const status = await remit(["status"], { env });
	assert.equal(status.code, 0, status.stderr);
	assert.equal(await connected(), before + 1);
	assert.equal((await remit(["logout"], { env })).code, 0);
	assert.equal(await connected(), before);
	assert.equal(existsSync(credentials), false);
});

const until = async <T>(look: () => Promise<T | undefined>): Promise<T> => {
	for (;;) {
		const found = await look();
		if (found) return found;
		await setTimeout(100);
	}
};

/** Starts a part of the server from its own package. */
const start = (name: string, file: string, env: object = {}): void => {
	processes.push(
		spawn(process.execPath, ["--import", "tsx", file], {
			cwd: join(REPO, "packages", name),
			env: { ...process.env, ...env },
			stdio: ["ignore", "ignore", "inherit"],
		}),
	);
};

const isLinux = process.platform === "linux";
it("sends a mail once, although the program is killed and the connection drops", {
	skip: !isLinux,
	timeout: 120_000,
}, async (t) => {
	start("queue-sidecar", "src/main.ts", {
		QUEUE_SIDECAR_PORT: queuePort,
		QUEUE_SIDECAR_DB: join(home, "queue.db"),
		QUEUE_SIDECAR_QUEUES_CONFIG: join(REPO, "deploy/vps/queues.json"),
	});
	await until(() =>
		fetch(`http://localhost:${queuePort}/health`).catch(() => undefined),
	);
	start("smtp-worker", "src/e2e-processor-shim.ts");
	const smtp = await startFakeSmtp();
	t.after(smtp.close);
	const made = await fetch(`${origin}/mcp/api/accounts`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${scriptToken}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			email: EMAIL,
			password: PASSWORD,
			imapHost: "127.0.0.1",
			imapPort: 1,
			imapTls: false,
			imapStartTls: false,
			smtpHost: "127.0.0.1",
			smtpPort: smtp.port,
			smtpTls: false,
			smtpStartTls: false,
		}),
	});
	const account = await made.json();
	assert.equal(made.status, 200, JSON.stringify(account));

	// Nothing listens on the port for reading mail, and sending works.
	const tested = await remit(
		[
			...["accounts", "test-connection", "--json", "--account-id"],
			...[account.accountId, "--username", EMAIL],
			...["--imap-host", "127.0.0.1", "--imap-port", "1"],
			...["--imap-tls=false", "--imap-start-tls=false"],
		],
		{ env: { REMIT_TOKEN: scriptToken, REMIT_SERVER: origin } },
	);
	assert.equal(tested.code, 1, tested.stderr);
	assert.match(tested.stderr, /imapSuccess is false/);
	const { imapError, ...connections } = JSON.parse(tested.stdout);
	assert.deepEqual(connections, { imapSuccess: false, smtpSuccess: true });
	assert.ok(imapError);

	const raw = Buffer.from(
		"From: Lee <lee@example.com>\r\nTo: owner@remit.test\r\nSubject: Lunch\r\n\r\nOn Friday?\r\n",
	);
	const store = await openStore(databases);
	t.after(store.close);
	const inbox = await seedMailbox(store, account, "INBOX");
	const imap = new FakeImapServer();
	imap.addFolder("INBOX");
	const uid = imap.deliver("INBOX", raw, {
		bodyStructure: { part: "1", type: "text/plain", size: 12 },
	});
	const storage = createFilesystemStorageService(storagePath);
	await syncFolder(store, account, inbox, imap, storage);
	const { messageId } = await messageAtUid(store, inbox, uid);
	await storeBody(store, storage, account, messageId, raw);

	const trash = await seedMailbox(store, account, "Trash", {
		specialUse: "Trash",
	});

	// Loses the answer to a send, after the server did it or before it heard of it.
	let cut: "answer" | "request" | undefined;
	const wire = createHttpServer(async (request, response) => {
		// More mail gets there after the command counted it.
		if (request.url?.includes("/trash/empty")) {
			await seedMessage(store, account, trash, 2);
		}
		const isCut = request.url?.endsWith("/send") && cut;
		if (isCut === "request") return void request.socket.destroy();
		const { method, headers } = request;
		const passed = httpRequest(`${origin}${request.url}`, { method, headers });
		passed.on("response", (answer) => {
			if (isCut) {
				answer.resume().on("end", () => request.socket.destroy());
				return;
			}
			response.writeHead(answer.statusCode ?? 500, answer.headers);
			answer.pipe(response);
		});
		request.pipe(passed);
	});
	const wirePort = await freePort();
	wire.listen(wirePort);
	t.after(() => wire.close());
	const own = join(home, "writer");
	mkdirSync(join(own, ".config/remit"), { recursive: true });
	writeFileSync(
		join(own, ".config/remit/config.json"),
		JSON.stringify({
			server: origin,
			api: `http://localhost:${wirePort}/mcp/api`,
			clientId: "",
		}),
	);
	// Writes the first time, and kills the command line. After that it changes nothing.
	const editor = join(home, "editor");
	writeFileSync(
		editor,
		`#!/bin/sh
[ -e "$0.ran" ] && exit 0
touch "$0.ran"
{ echo "Friday is fine."; cat "$1"; } > "$0.text" && cat "$0.text" > "$1"
kill -9 "$(ps -o ppid= -p $PPID | tr -d ' ')"
`,
		{ mode: 0o700 },
	);
	const env = {
		HOME: own,
		XDG_CONFIG_HOME: join(own, ".config"),
		XDG_STATE_HOME: join(own, ".local/state"),
		REMIT_TOKEN: scriptToken,
		EDITOR: editor,
	};
	const killed = await inTerminal(["reply", messageId], "y", env);
	assert.doesNotMatch(killed.shown, /Send it/);
	// The same command again goes on with the same mail, whichever way its send got lost.
	cut = "request";
	const unsent = await inTerminal(["reply", messageId], "y", env);
	assert.match(unsent.shown, /Going on with the text/);
	const id = /Sending draft (\w+)/.exec(unsent.shown)?.[1] ?? "";
	cut = "answer";
	const unheard = await inTerminal(["reply", messageId], "y", env);
	assert.match(unheard.shown, new RegExp(`Sending draft ${id}`));
	assert.equal(unheard.code, 1);
	const sent = async (draft: string) => {
		const { accountConfigId } = account;
		const mail = await store.outboxMessage.get(accountConfigId, draft);
		return mail.status === "sent" ? mail : undefined;
	};
	const reply = await until(() => sent(id));
	const unfiled = { status: "unfiled" } as const;
	await store.outboxMessage.updateIfUnchanged(
		account.accountConfigId,
		reply,
		unfiled,
	);
	const again = await inTerminal(["reply", messageId], "n", env);
	assert.match(again.shown, /may already have arrived\. Send it again\?/);
	assert.match(again.shown, /Nothing was sent/);
	cut = undefined;
	assert.equal((await remit(["send", id], { env })).code, 2);
	for (const status of ["draft", "failed"] as const) {
		await store.outboxMessage.update(account.accountConfigId, id, { status });
		assert.match(
			(await remit(["outbox", id], { env })).stdout,
			status === "failed" ? /May have been sent/ : /earlier attempt may have/,
		);
		const edited = await remit(["edit", id, "--subject", "Again"], { env });
		assert.equal(edited.code, 1);
		assert.match(edited.stderr, /may already have arrived/);
		const unasked = await remit(["send", id], { env });
		assert.equal(unasked.code, 2);
		assert.equal(unasked.stderr, UNASKED);
		const asked = await inTerminal(["send", id], "n", env);
		assert.match(asked.shown, /may already have arrived\. Send it again\?/);
	}
	const forced = await remit(["send", id, "--force"], { env });
	assert.equal(forced.code, 0, forced.stderr);
	await until(() => sent(id));

	// A script makes a draft, and sends it by its id as often as it likes.
	const write = ["write", "--to", "lee@example.com", "--json", "--text-body"];
	const drafted = async (text: string): Promise<string> =>
		JSON.parse((await remit([...write, text], { env })).stdout).outboxMessageId;
	await drafted("Only a draft.");
	for (const lost of ["request", "answer"] as const) {
		const draft = await drafted(`The ${lost} got lost.`);
		cut = lost;
		assert.equal((await remit(["send", draft], { env })).code, 1);
		cut = undefined;
		const repeated = await remit(["send", draft], { env });
		assert.equal(repeated.code, lost === "answer" ? 1 : 0, repeated.stderr);
		await until(() => sent(draft));
		assert.equal((await remit(["send", draft], { env })).code, 1);
	}

	// The worker takes one job after the other, so a third reply would be here by now.
	const mails = smtp.received.join("").split("\r\n.\r\n").slice(0, -1);
	assert.equal(mails.length, 4);
	assert.match(mails[0] ?? "", /Friday is fine\..*> On Friday\?/s);
	assert.match(mails[1] ?? "", /Friday is fine\..*> On Friday\?/s);
	assert.match(mails[2] ?? "", /The request got lost\./);
	assert.match(mails[3] ?? "", /The answer got lost\./);

	// What --force agrees to is the mail that was there, so other mail stops it.
	await seedMessage(store, account, trash, 1);
	const emptied = await remit(["trash", "empty", "--force"], { env });
	assert.equal(emptied.code, 1);
	assert.match(
		emptied.stderr,
		/holds other mail by now, so nothing was erased/,
	);
	const kept = await store.message.listAllByMailbox(trash.mailboxId);
	assert.deepEqual(
		kept.map(({ status }) => status),
		["active", "active"],
	);

	// Somebody changes a draft in the app while it is open in the editor.
	const outboxMessageId = await drafted("First.");
	writeFileSync(
		editor,
		`#!/bin/sh
"${REMIT}" drafts update ${outboxMessageId} --text-body "From the app." >/dev/null
{ echo "Mine."; cat "$1"; } > "$0.text" && cat "$0.text" > "$1"
`,
	);
	const late = await inTerminal(["edit", outboxMessageId], "y", env);
	assert.match(late.shown, /changed somewhere else since you opened it/);
	writeFileSync(editor, "#!/bin/sh\n");
	const next = await inTerminal(["edit", outboxMessageId], "n", env);
	assert.match(next.shown, /What is below the line has changed/);
	const { textBody, status } = await store.outboxMessage.get(
		account.accountConfigId,
		outboxMessageId,
	);
	assert.deepEqual(
		{ textBody, status },
		{ textBody: "Mine.\nFirst.", status: "draft" },
	);

	// A script that lost the answer makes the draft again, before anybody is in it.
	const make = async (text: string) => {
		const to = ["--account-id", account.accountId, "--empty-to-addresses"];
		const key = ["--draft-key", "key-of-this-draft", "--json"];
		const command = ["drafts", "create", ...to, ...key, "--text-body", text];
		return remit(command, { env });
	};
	const noneInTo = await make("Who gets this?");
	assert.equal(noneInTo.code, 0, noneInTo.stderr);
	const repeat = await make("Older.");
	assert.deepEqual(JSON.parse(repeat.stdout), JSON.parse(noneInTo.stdout));
	const nobody = JSON.parse(noneInTo.stdout).outboxMessageId;
	assert.match((await remit(["outbox"], { env })).stdout, /\(nobody\)/);
	const unaddressed = await remit(["send", nobody], { env });
	assert.match(unaddressed.stderr, /nobody to send to/);
	await remit(["drafts", "delete", nobody, "--force"], { env });
	const tooLate = await make("Back again.");
	assert.equal(tooLate.code, 1);
	assert.match(tooLate.stderr, /no longer there/);

	// A forward without its original only goes out when somebody says so.
	const forward = await drafted("For you.");
	await store.outboxMessage.update(account.accountConfigId, forward, {
		missingOriginalId: messageId,
	});
	const refused = await remit(["send", forward], { env });
	assert.equal(refused.code, 1);
	assert.match(refused.stderr, /not completely in this draft/);
	assert.match(refused.stderr, /forward_original_missing/);
	const chosen = await remit(["send", forward, "--without-original"], { env });
	assert.equal(chosen.code, 0, chosen.stderr);
	await until(() => sent(forward));

	// A draft that this sign-in can't see can be somebody else's, so its text stays.
	const writing = join(env.XDG_STATE_HOME, "remit/writing");
	const gone = "a".repeat(25);
	mkdirSync(join(writing, "write"), { recursive: true });
	writeFileSync(join(writing, "write/mail.txt"), "Not sent yet.");
	writeFileSync(join(writing, "write/draft"), gone);
	const another = ["write", "--to", "lee@example.com", "--subject", "Lunch"];
	const unseen = await inTerminal(another, "n", env);
	assert.match(unseen.shown, /Your text is still on this computer/);
	const left = join(writing, `left-${gone}`, "mail.txt");
	assert.equal(readFileSync(left, "utf8"), "Not sent yet.");
	const fresh = await inTerminal(another, "n", env);
	assert.match(fresh.shown, /You wrote nothing/);
	assert.equal(readFileSync(left, "utf8"), "Not sent yet.");
});

it("takes the address of an account, and loads the settings that it saved", async () => {
	const env = { REMIT_TOKEN: scriptToken, REMIT_SERVER: origin };
	const run = (command: string, input = "") =>
		remit(command.split(" "), { env, input });
	const second = "second@remit.test";
	const servers = "--imap-host 127.0.0.1 --imap-port 1 --imap-tls=false";
	const added = await run(
		`accounts create --email ${second} ${servers} --imap-start-tls=false --password-file -`,
		PASSWORD,
	);
	assert.equal(added.code, 0, added.stderr);
	const listed = await run("accounts");
	assert.match(listed.stdout, new RegExp(` ${second} `));
	assert.match((await run("status")).stdout, new RegExp(`  ${second}  \\w+`));

	assert.equal((await run(`filters list ${second}`)).code, 0);
	const unknown = await run("sync start nobody@remit.test");
	assert.equal(unknown.code, 2);
	assert.match(unknown.stderr, /No account is called "nobody@remit\.test"/);
	const before = await run(`sync ${second}`);
	assert.equal(before.code, 2);
	assert.match(before.stderr, /remit sync start <account>/);

	// A draft goes to another account, and gets another id and link with it.
	const written = await run(
		`write --to lee@example.com --subject Lunch --text-body Hello --account ${EMAIL} --json`,
	);
	const old = JSON.parse(written.stdout);
	await run("outbox");
	const moved = await run(
		`edit ${old.outboxMessageId} --account ${second.toUpperCase()}`,
	);
	assert.equal(moved.code, 0, moved.stderr);
	assert.match((await run("send 1")).stderr, /has no mail 1\. Run it again/);
	const [, id = "", link] =
		/remit send (\w+)\nLink: (\S+)\n/.exec(moved.stdout) ?? [];
	assert.notEqual(id, old.outboxMessageId);
	const app = process.env.PUBLIC_ORIGIN;
	assert.equal(link, `${app}/mail/outbox/draft/${id}`);
	assert.match((await run(`outbox ${id}`)).stdout, /From: +second@remit\.test/);
	const late = await run(`send ${old.outboxMessageId}`);
	assert.equal(late.code, 1);
	assert.match(late.stderr, /got another account/);
	const stranger = await run(`edit ${id} --account nobody`);
	assert.equal(stranger.code, 2);
	assert.match(stranger.stderr, /No account is called "nobody"/);
	const back = await run(`edit ${id} --account ${EMAIL} --json`);
	const draft = JSON.parse(back.stdout);
	assert.equal(draft.accountId, old.accountId);
	assert.notEqual(draft.outboxMessageId, id);
	assert.equal(draft.link, `${app}/mail/outbox/draft/${draft.outboxMessageId}`);

	const saved = join(home, "remit.json");
	const exported = await run("config export");
	assert.ok(JSON.parse(exported.stdout).schemaVersion, exported.stderr);
	writeFileSync(saved, exported.stdout);
	const removal = `accounts delete ${second} --force`;
	assert.equal((await run(removal)).code, 0);
	// The worker that clears a removed account doesn't run here.
	const database = openSqlite({ filename: databases.app, mode: "open" });
	database.exec("DELETE FROM account WHERE deleted_at IS NOT NULL");
	database.close();
	const loading = "--mode apply --on-existing merge";
	const loaded = await run(`config import --document ${saved} ${loading}`);
	assert.equal(loaded.code, 0, loaded.stdout + loaded.stderr);
	assert.match((await run("accounts")).stdout, new RegExp(` ${second} `));
	const checked = `config import --document - --on-existing merge`;
	assert.equal((await run(checked, exported.stdout)).code, 0);
	assert.equal((await run(checked, "")).code, 2);
	assert.notEqual((await run(checked, "{}")).code, 0);
});

it("saves events in the backend, and nothing without it", async () => {
	const backend = spawn(
		process.execPath,
		["--import", "tsx", "dev-server/server.ts"],
		{
			cwd: join(REPO, "packages/backend"),
			env: { ...process.env, SERVER_PORT: String(backendPort) },
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	processes.push(backend);
	let log = "";
	backend.stdout.on("data", (text) => {
		log += text;
	});
	await until(() =>
		fetch(`http://localhost:${backendPort}/health`).catch(() => undefined),
	);

	const env = { REMIT_TOKEN: scriptToken, REMIT_SERVER: origin };
	const events = (...args: string[]) =>
		remit(["events", ...args, "--json"], { env });
	const read = ({ code, stdout, stderr }: Outcome) => {
		assert.equal(code, 0, stderr);
		return JSON.parse(stdout);
	};
	const week = [
		...["--from", "2027-01-11T00:00:00Z"],
		...["--to", "2027-01-18T00:00:00Z"],
	];
	const titles = async () =>
		read(await events("list", ...week)).items.map(
			(event: { summary: string }) => event.summary,
		);
	const { items } = read(await remit(["calendars", "list", "--json"], { env }));
	const { calendarId } = items.find(
		(calendar: { componentSet: string }) =>
			calendar.componentSet === "VeventOnly",
	);
	const calendar = ["--calendar-id", calendarId];
	const lunch = [
		...[...calendar, "--summary", "Lunch", "--force"],
		...["--start", "2027-01-11T12:00:00Z", "--end", "2027-01-11T13:00:00Z"],
	];

	const made = read(await events("create", ...lunch));
	const id = made.calendarObjectId;
	const change = [id, ...calendar, "--if-match", made.etag, "--force"];
	const dinner = ["update", ...change, "--summary", "Dinner"];
	assert.equal(read(await events(...dinner)).summary, "Dinner");
	assert.match((await events(...dinner)).stderr, /precondition_failed/);
	assert.deepEqual(await titles(), ["Dinner"]);
	read(await events("delete", id, ...calendar, "--force"));
	const requests = log
		.split("\n")
		.filter((line) => line.includes('"Request completed"'))
		.map((line) => JSON.parse(line))
		.map(({ method, path, statusCode }) => [method, path, statusCode]);
	assert.deepEqual(requests, [
		["POST", "/calendar-events", 200],
		["PATCH", `/calendar-events/${id}`, 200],
		["PATCH", `/calendar-events/${id}`, 412],
		["DELETE", `/calendar-events/${id}`, 200],
	]);

	backend.kill("SIGKILL");
	await once(backend, "exit");
	const unsaved = await events("create", ...lunch);
	assert.equal(unsaved.code, 1);
	assert.match(unsaved.stderr, /can't be reached\. Nothing was saved/);
	assert.deepEqual(await titles(), []);
});
