import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { SqliteValue } from "@remit/drizzle-service/sqlite";
import {
	migrateSqlite,
	openSqlite,
	type SqliteHandle,
} from "@remit/drizzle-service/sqlite";
import { type Auth, CLIENT_IP_HEADER, createAuth } from "./auth.js";
import { openIdentityStore } from "./identity-store.js";
import {
	createPeopleDirectory,
	type PeopleAdmin,
	resetIdentifierOf,
} from "./people.js";

const ORIGIN = "http://localhost:3000";
const MIGRATIONS = resolve(
	import.meta.dirname,
	"../../../deploy/vps/migrations-sqlite",
);
const PASSWORD = "correct horse battery staple";
const PEER = "198.51.100.23";

let dir: string;
let filename: string;
let file: SqliteHandle;
let auth: Auth;
let people: PeopleAdmin;

const post = (path: string, body: unknown, headers = {}) =>
	auth.handler(
		new Request(`${ORIGIN}/api/auth${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: ORIGIN,
				...headers,
			},
			body: JSON.stringify(body),
		}),
	);

const tokenStatus = async (cookie: string): Promise<number> =>
	(
		await auth.handler(
			new Request(`${ORIGIN}/api/auth/token`, { headers: { cookie } }),
		)
	).status;

const cookiesOf = (response: Response): string =>
	response.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ");

// Each group signs in from its own address: the sign-in limit is five a minute
// per address, and the groups together sign in more often than that.
const signInFrom =
	(clientIp: string) =>
	(email: string, password = PASSWORD) =>
		post(
			"/sign-in/email",
			{ email, password },
			{ [CLIENT_IP_HEADER]: clientIp },
		);

const signUp = async (email: string, clientIp = PEER): Promise<string> => {
	const response = await post(
		"/sign-up/email",
		{ email, password: PASSWORD, name: email },
		{ [CLIENT_IP_HEADER]: clientIp },
	);
	assert.equal(response.status, 200);
	return ((await response.json()) as { user: { id: string } }).user.id;
};

const rows = (statement: string, ...params: SqliteValue[]): unknown[] =>
	file.sqlite.prepare(statement).all(...params);

const run = (statement: string, ...params: SqliteValue[]): void => {
	file.sqlite.prepare(statement).run(...params);
};

const codeOf = async (response: Response): Promise<string | undefined> =>
	((await response.json()) as { code?: string }).code;

before(async () => {
	dir = mkdtempSync(join(tmpdir(), "remit-people-"));
	filename = join(dir, "app.db");
	file = openSqlite({
		filename,
		mode: "create",
	});
	for (const set of ["app", "mcp"]) {
		migrateSqlite(file, {
			migrationsFolder: join(MIGRATIONS, set),
			migrationsTable: `__drizzle_migrations_${set}`,
		});
	}

	const store = await openIdentityStore(filename);
	auth = await createAuth(
		{
			connectionString: filename,
			secret: "people-test-secret-value-of-32-chars-min",
			baseURL: ORIGIN,
			selfSignUpEnabled: true,
			signInEnabled: true,
		},
		store,
	);
	people = await createPeopleDirectory({
		auth,
		store,
		baseURL: ORIGIN,
	});
});

after(() => {
	people.close();
	file.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("an active browser session", () => {
	it("renews on use and works past its original expiry", async (t) => {
		const userId = await signUp("rolling@remit.test");
		const signedIn = await signInFrom("198.51.100.71")("rolling@remit.test");
		assert.equal(signedIn.status, 200);
		const cookie = cookiesOf(signedIn);
		const issuedAt = Date.now();
		t.mock.timers.enable({
			apis: ["Date"],
			now: issuedAt + 89 * 24 * 60 * 60 * 1000,
		});
		assert.equal(await tokenStatus(cookie), 200);
		t.mock.timers.setTime(issuedAt + 91 * 24 * 60 * 60 * 1000);
		assert.equal(await tokenStatus(cookie), 200);
		assert.ok(
			(
				rows(
					"SELECT expires_at FROM auth_session WHERE user_id = ?",
					userId,
				) as { expires_at: number }[]
			).some((row) => row.expires_at * 1000 > Date.now()),
		);
	});
});

describe("a disabled account", () => {
	const signIn = signInFrom("198.51.100.31");
	const EMAIL = "disabled@remit.test";
	let userId: string;

	before(async () => {
		userId = await signUp(EMAIL);
		run("UPDATE auth_user SET disabled = 1 WHERE id = ?", userId);
	});

	it("is refused after a right password, with a record, and answers 401 to a wrong one", async () => {
		const right = await signIn(EMAIL);
		assert.equal(right.status, 403);
		assert.equal(await codeOf(right), "ACCOUNT_DISABLED");
		assert.equal(right.headers.getSetCookie().length, 0);
		assert.ok(
			rows(
				"SELECT 1 FROM identity_audit_event WHERE action = 'SignInRefusedDisabled' AND outcome = 'RefusedDisabled' AND target = ?",
				userId,
			).length > 0,
		);

		assert.equal((await signIn(EMAIL, "not the password")).status, 401);
	});

	it("loses a session that raced the disable, at its next token mint", async () => {
		assert.ok(people.enableByEmail(EMAIL));
		const signedIn = await signIn(EMAIL);
		assert.equal(signedIn.status, 200);
		const cookie = cookiesOf(signedIn);
		run("UPDATE auth_user SET disabled = 1 WHERE id = ?", userId);

		const minted = await auth.handler(
			new Request(`${ORIGIN}/api/auth/token`, { headers: { cookie } }),
		);
		assert.equal(minted.status, 403);
		assert.equal(await codeOf(minted), "ACCOUNT_DISABLED");
		assert.deepEqual(
			rows("SELECT id FROM auth_session WHERE user_id = ?", userId),
			[],
		);
	});

	it("signs in again once enabled", async () => {
		assert.ok(people.enableByEmail(EMAIL));
		assert.equal((await signIn(EMAIL)).status, 200);
	});
});

describe("a password reset link", () => {
	const signIn = signInFrom("198.51.100.32");
	const EMAIL = "reset@remit.test";
	const NEW_PASSWORD = "a different long passphrase";
	let userId: string;
	let token: string;

	const issue = async (): Promise<string> => {
		const resetUrl = await people.resetByEmail(EMAIL);
		assert.ok(resetUrl);
		const [link, token] = resetUrl.split(/\/(?=[^/]+$)/);
		assert.equal(link, `${ORIGIN}/reset-password`);
		assert.ok(token);
		return token;
	};

	const redeem = (resetToken: string, newPassword = NEW_PASSWORD) =>
		post(
			"/reset-password",
			{ token: resetToken, newPassword },
			{ [CLIENT_IP_HEADER]: PEER },
		);

	before(async () => {
		userId = await signUp(EMAIL);
		token = await issue();
	});

	it("is stored only as a digest", () => {
		const stored = JSON.stringify(rows("SELECT * FROM auth_verification"));
		assert.ok(!stored.includes(token));
		assert.equal(
			rows(
				"SELECT 1 FROM auth_verification WHERE identifier = ? AND value = ?",
				resetIdentifierOf(token),
				userId,
			).length,
			1,
		);
	});

	it("stops the old password and every session at once", async () => {
		assert.equal((await signIn(EMAIL)).status, 401);
		assert.deepEqual(
			rows("SELECT id FROM auth_session WHERE user_id = ?", userId),
			[],
		);
	});

	it("works once, and a second redeem is refused with a record carrying the client address", async () => {
		assert.equal((await redeem(token)).status, 200);
		assert.equal((await signIn(EMAIL, NEW_PASSWORD)).status, 200);

		const again = await redeem(token, "yet another long passphrase");
		assert.equal(again.status, 400);
		assert.deepEqual(
			rows(
				"SELECT actor, target, client_ip AS clientIp FROM identity_audit_event WHERE action = 'PasswordResetRefused'",
			),
			[{ actor: "unknown", target: "unknown", clientIp: PEER }],
		);
		assert.equal(
			rows(
				"SELECT 1 FROM identity_audit_event WHERE action = 'PasswordResetRedeemed' AND target = ? AND client_ip = ?",
				userId,
				PEER,
			).length,
			1,
		);
	});

	it("is refused past its expiry", async () => {
		const expired = await issue();
		run(
			"UPDATE auth_verification SET expires_at = ? WHERE value = ?",
			Math.floor(Date.now() / 1000) - 60,
			userId,
		);
		assert.equal((await redeem(expired)).status, 400);
	});

	it("dies when a newer one is issued, and the newer one survives", async () => {
		const older = await issue();
		const newer = await issue();
		assert.deepEqual(
			rows("SELECT identifier FROM auth_verification WHERE value = ?", userId),
			[{ identifier: resetIdentifierOf(newer) }],
		);
		assert.equal((await redeem(older)).status, 400);
		assert.equal((await redeem(newer)).status, 200);
	});
});

describe("a deleted sign-in", () => {
	const CLIENT_IP = "198.51.100.33";
	const signIn = signInFrom(CLIENT_IP);

	const tablesWith = (...values: string[]): string[] =>
		(
			rows("SELECT name FROM sqlite_master WHERE type = 'table'") as {
				name: string;
			}[]
		)
			.map(({ name }) => name)
			.filter((name) => {
				const stored = JSON.stringify(rows(`SELECT * FROM "${name}"`));
				return values.some((value) => stored.includes(value));
			})
			.sort();

	const connectApp = (userId: string): void => {
		const client = `app-of-${userId}`;
		run(
			"INSERT INTO mcp_oauth_client (id, client_id, redirect_uris, user_id) VALUES (?, ?, '[]', ?)",
			client,
			client,
			userId,
		);
		for (const table of ["mcp_oauth_consent", "mcp_oauth_access_token"]) {
			run(
				`INSERT INTO ${table} (id, client_id, user_id, scopes) VALUES (?, ?, ?, '[]')`,
				userId,
				client,
				userId,
			);
		}
		run(
			"INSERT INTO mcp_oauth_refresh_token (id, token, client_id, user_id, scopes) VALUES (?, ?, ?, ?, '[]')",
			userId,
			userId,
			client,
			userId,
		);
		run(
			"INSERT INTO mcp_session (id, expires_at, token, updated_at, user_id) VALUES (?, 0, ?, 0, ?)",
			userId,
			userId,
			userId,
		);
		run(
			"INSERT INTO mcp_device_code (id, device_code, user_code, user_id, expires_at, status) VALUES (?, ?, ?, ?, 0, 'approved')",
			userId,
			userId,
			userId,
			userId,
		);
	};

	it("leaves only its audit records, and nothing of anybody else goes", async () => {
		const EMAIL = "leaving@remit.test";
		const KEPT = "staying@remit.test";
		const userId = await signUp(EMAIL, CLIENT_IP);
		const kept = await signUp(KEPT, CLIENT_IP);
		for (const [id, email] of [
			[userId, EMAIL],
			[kept, KEPT],
		] as const) {
			connectApp(id);
			assert.ok(await people.resetByEmail(email));
		}
		const ofKept = tablesWith(kept, KEPT);
		assert.deepEqual(tablesWith(userId, EMAIL), ofKept);

		for (const _ of ["deleted", "already gone"]) people.deleteSignIn(userId);

		assert.deepEqual(tablesWith(userId, EMAIL), ["identity_audit_event"]);
		assert.deepEqual(tablesWith(kept, KEPT), ofKept);
	});

	it("ends an open session, which can still sign out, and the address can sign up again", async () => {
		const EMAIL = "back@remit.test";
		const userId = await signUp(EMAIL, CLIENT_IP);
		const cookie = cookiesOf(await signIn(EMAIL));
		assert.equal(await tokenStatus(cookie), 200);

		people.deleteSignIn(userId);

		assert.equal(await tokenStatus(cookie), 401);
		assert.equal((await post("/sign-out", {}, { cookie })).status, 200);
		assert.equal((await signIn(EMAIL)).status, 401);
		assert.notEqual(await signUp(EMAIL, CLIENT_IP), userId);
	});
});
