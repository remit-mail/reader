// Signs the built command line in at the real connector, approves it as a person does, and
// ends the sign-in from both sides. `just build` in packages/remit-cli makes the program.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	createAuth,
	openIdentityStore,
	resolveAuthConfig,
} from "@remit/auth-service";
import { migrateSqlite, openSqlite } from "@remit/drizzle-service/sqlite";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const REMIT = join(
	REPO,
	process.env.REMIT_PROGRAM ?? "packages/remit-cli/target/release/remit",
);
const EMAIL = "owner@remit.test";
const PASSWORD = "correct horse battery staple";

interface Outcome {
	code: number | null;
	stdout: string;
	stderr: string;
}

const home = mkdtempSync(join(tmpdir(), "remit-cli-"));
const config = join(home, ".config/remit");
const credentials = join(config, "credentials.json");
let connector: ChildProcess;
let origin: string;
let cookie: string;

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
	{ env = {}, said }: { env?: object; said?: (text: string) => void } = {},
): Promise<Outcome> => {
	const child = spawn(REMIT, args, {
		env: { ...own, ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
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
): Promise<{ code: number | null; shown: string }> => {
	const command = [REMIT, ...args].join(" ");
	const child = spawn("script", ["-qec", command, "/dev/null"], {
		env: own,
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
		assert.equal(decided.status, 200, await decided.text());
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
const connected = async (): Promise<number> => {
	const page = await fetch(`${origin}/apps`, { headers: { cookie } });
	return (await page.text()).match(/name="client_id"/g)?.length ?? 0;
};

before(async () => {
	const port = await freePort();
	origin = `http://localhost:${port}`;
	Object.assign(process.env, {
		SQLITE_APP_DB_PATH: join(home, "app.db"),
		SQLITE_MAIL_DB_PATH: join(home, "mail.db"),
		SQLITE_SEARCH_DB_PATH: join(home, "search.db"),
		STORAGE_LOCAL_PATH: join(home, "storage"),
	});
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
	await auth.api.signUpEmail({
		body: { email: EMAIL, password: PASSWORD, name: "Owner" },
	});
	connector = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
		cwd: join(REPO, "packages/mcp-server"),
		env: {
			...process.env,
			MCP_PORT: String(port),
			MCP_PUBLIC_ORIGIN: origin,
			MCP_AUTH_SECRET: "only-for-this-test-0123456789abcdef",
			MCP_PAGE_ASSETS_DIR: join(REPO, "packages/mcp-server/dist/pages"),
		},
		stdio: ["ignore", "pipe", "inherit"],
	});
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
	connector.kill();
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

	// A script can't erase mail for good, with or without a yes.
	const id = "a".repeat(25);
	for (const yes of [[], ["--yes"]]) {
		for (const command of [
			["messages", "delete", "--message-ids", id],
			["folders", "delete", id, id],
		]) {
			const erased = await remit([...command, "--permanent", ...yes]);
			assert.equal(erased.code, 2);
			assert.match(erased.stderr, /A person has to confirm it in a terminal/);
		}
	}

	for (const command of [
		["erase", id],
		["trash", "empty"],
	]) {
		const erased = await remit(command);
		assert.equal(erased.code, 2);
		assert.match(erased.stderr, /^Nothing was erased. Only a person/);
	}

	// A mail is made first, and then sent by its id. The help offers nothing else.
	const mail = join(home, "mail.json");
	const input = { accountId: id, toAddresses: [EMAIL], sendImmediately: true };
	writeFileSync(mail, JSON.stringify(input));
	const create = ["drafts", "create"];
	const sent = await remit([...create, "--input", mail, "--yes"]);
	assert.equal(sent.code, 1);
	assert.match(sent.stderr, /made as a draft first/);
	const help = await remit([...create, "--help"]);
	assert.doesNotMatch(help.stdout, /--send-immediately/);

	// It has to say itself which account goes. An empty folder needs nothing.
	const removal = ["accounts", "delete", id, "--yes"];
	const unconfirmed = await remit(removal);
	assert.match(unconfirmed.stderr, /confirmation is required/);
	const confirmed = await remit([...removal, "--confirmation", EMAIL]);
	const emptyFolder = await remit(["folders", "delete", id, id]);
	for (const { code, stderr } of [confirmed, emptyFolder]) {
		assert.equal(code, 1);
		assert.match(stderr, /not found/i);
	}

	// A person sees how many go, and types nothing but the answer.
	if (process.platform === "linux") {
		const erase = ["messages", "delete", "--message-ids", id, "--permanent"];
		const refused = await inTerminal(erase, "n");
		assert.match(refused.shown, /This erases 1 message from the mail server/);
		assert.match(refused.shown, /Nothing was sent/);
		const agreed = await inTerminal(erase, "y");
		assert.match(agreed.shown, /failureCount is 1/);
		assert.equal(agreed.code, 1);
	}

	const { clientId } = JSON.parse(
		readFileSync(join(config, "config.json"), "utf8"),
	);
	await post("/apps", { client_id: clientId });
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

it("prints a token for a script, and keeps nothing", async () => {
	const printed = await login([origin, "--print"]);
	const env = { REMIT_TOKEN: printed.stdout.trim(), REMIT_SERVER: origin };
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
