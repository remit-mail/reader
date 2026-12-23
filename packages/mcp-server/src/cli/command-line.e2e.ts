// Signs the built command line in at the real connector, approves it as a person does, and
// ends the sign-in from both sides. `just build` in packages/remit-cli makes the program.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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
const REMIT = join(REPO, "packages/remit-cli/target/release/remit");
const EMAIL = "owner@remit.test";
const PASSWORD = "correct horse battery staple";

interface Outcome {
	code: number | null;
	stdout: string;
	stderr: string;
}

const home = mkdtempSync(join(tmpdir(), "remit-cli-"));
const config = join(home, ".config/remit");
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

/** Runs the command line, and hands over what it says while it runs. */
const remit = (
	args: string[],
	{ env = {}, said }: { env?: object; said?: (text: string) => void } = {},
): Promise<Outcome> => {
	const child = spawn(REMIT, args, {
		env: { PATH: process.env.PATH, HOME: home, ...env },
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

/** Signs in, and answers on the page as soon as the link is there. */
const login = async (
	args: string[],
	action: "approve" | "deny" = "approve",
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
		said: (text) => {
			const link = /^ {2}(http\S+)\n/m.exec(text)?.[1];
			if (link) page ??= answer(link);
		},
	});
	assert.ok(page, outcome.stderr);
	return { ...outcome, page: await page };
};

const appsPage = async (): Promise<string> =>
	(await fetch(`${origin}/apps`, { headers: { cookie } })).text();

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

it("signs in, stays signed in, and says so when somebody disconnects it", async () => {
	const signedIn = await login([origin]);
	assert.equal(signedIn.code, 0, signedIn.stderr);
	assert.match(signedIn.page, new RegExp(`remit on ${hostname()}`));
	assert.match(signedIn.stderr, /You are signed in to http/);
	assert.equal(statSync(config).mode & 0o777, 0o700);
	assert.equal(statSync(join(config, "credentials.json")).mode & 0o777, 0o600);

	const accounts = await remit(["accounts", "list", "--json"]);
	assert.equal(accounts.code, 0, accounts.stderr);
	assert.deepEqual(JSON.parse(accounts.stdout).accounts, []);
	const status = await remit(["status", "--json"]);
	assert.deepEqual(JSON.parse(status.stdout), {
		server: origin,
		signedIn: true,
	});

	const { clientId } = JSON.parse(
		readFileSync(join(config, "config.json"), "utf8"),
	);
	assert.match(await appsPage(), new RegExp(`value="${clientId}"`));
	await post("/apps", { client_id: clientId });
	const refused = await remit(["accounts", "list"]);
	assert.equal(refused.code, 1);
	assert.match(
		refused.stderr,
		new RegExp(`Sign in again with: remit login ${origin}\n$`),
	);
});

it("signs out here and on the server, and replaces a sign-in", async () => {
	await login([origin]);
	const again = await login([]);
	assert.equal(again.code, 0, again.stderr);
	assert.equal((await appsPage()).match(/name="client_id"/g)?.length, 1);

	const { token } = JSON.parse(
		readFileSync(join(config, "credentials.json"), "utf8"),
	);
	const signedOut = await remit(["logout"]);
	assert.equal(signedOut.code, 0, signedOut.stderr);
	assert.throws(() => statSync(join(config, "credentials.json")));
	assert.doesNotMatch(await appsPage(), /name="client_id"/);
	const env = { REMIT_TOKEN: token, REMIT_SERVER: origin };
	assert.equal((await remit(["status"], { env })).code, 1);
	assert.equal((await remit(["logout"])).code, 0);
});

it("prints a token for a script, and keeps nothing", async () => {
	const printed = await login([origin, "--print"]);
	const env = { REMIT_TOKEN: printed.stdout.trim(), REMIT_SERVER: origin };
	const listed = await remit(["calendars", "list", "--json"], { env });
	assert.equal(listed.code, 0, listed.stderr);
	assert.equal((await remit(["status"])).code, 1);
});

it("stops when the person refuses", async () => {
	const refused = await login([origin], "deny");
	assert.equal(refused.code, 1);
	assert.match(refused.stderr, /refused in the app/);
	assert.equal((await remit(["status"])).code, 1);
});
