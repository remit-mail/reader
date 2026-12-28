import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { openSqlite, type SqliteHandle } from "@remit/drizzle-service/sqlite";
import { createShippedSqliteFiles } from "@remit/drizzle-service/test-sqlite";
import { type Auth, createAuth } from "./auth.js";
import { openIdentityStore } from "./identity-store.js";
import { personOfSession } from "./session.js";

const ORIGIN = "https://mail.example.com";
const EMAIL = "kim@example.com";
const PASSWORD = "correct horse battery staple";
const SIGNING_OUT = "remit-signing-out=true";

let dir: string;
let filename: string;
let file: SqliteHandle;
let auth: Auth;
let cookie: string;

const build = async (signInEnabled: boolean): Promise<Auth> =>
	createAuth(
		{
			connectionString: filename,
			secret: "session-test-secret-value-32chars-minimum",
			baseURL: ORIGIN,
			selfSignUpEnabled: true,
			signInEnabled,
		},
		await openIdentityStore(filename),
	);

const post = (path: string, body: object, value = ""): Promise<Response> =>
	auth.handler(
		new Request(`${ORIGIN}/api/auth${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: ORIGIN,
				cookie: value,
			},
			body: JSON.stringify(body),
		}),
	);

const sessionCookieOf = (response: Response): string =>
	response.headers.getSetCookie()[0]?.split(";")[0] ?? "";

const emailOf = async (from: Auth, value: string) =>
	(await personOfSession(from, new Headers({ cookie: value })))?.email;

const endOfSession = (): unknown =>
	file.sqlite.prepare("SELECT expires_at FROM auth_session").get();

before(async () => {
	dir = mkdtempSync(join(tmpdir(), "remit-session-"));
	createShippedSqliteFiles(dir);
	filename = join(dir, "app.db");
	file = openSqlite({ filename, mode: "create" });
	auth = await build(true);
	cookie = sessionCookieOf(
		await post("/sign-up/email", {
			email: EMAIL,
			password: PASSWORD,
			name: "Kim",
		}),
	);
});

after(() => {
	file.close();
	rmSync(dir, { recursive: true, force: true });
});

test("a session cookie gives its person, and a changed one or none gives nobody", async () => {
	assert.deepEqual(await personOfSession(auth, new Headers({ cookie })), {
		sub: (
			file.sqlite.prepare("SELECT id FROM auth_user").get() as { id: string }
		).id,
		email: EMAIL,
		expiresAt: (endOfSession() as { expires_at: number }).expires_at * 1000,
	});
	assert.equal(await emailOf(auth, cookie.replace("=", "=x")), undefined);
	assert.equal(await emailOf(auth, ""), undefined);
});

test("reading an older session leaves its end to the answer that renews the cookie", async () => {
	file.sqlite
		.prepare("UPDATE auth_session SET expires_at = expires_at - ?")
		.run(2 * 24 * 60 * 60);
	const end = endOfSession();

	assert.equal(await emailOf(auth, cookie), EMAIL);
	assert.deepEqual(endOfSession(), end);
});

test("a person who is signing out is nobody, and can sign out and in again", async () => {
	const both = `${cookie}; ${SIGNING_OUT}`;
	assert.equal(await emailOf(auth, both), undefined);
	const token = await auth.handler(
		new Request(`${ORIGIN}/api/auth/token`, { headers: { cookie: both } }),
	);
	assert.equal(token.status, 403);

	assert.equal((await post("/sign-out", {}, both)).status, 200);
	assert.equal(await emailOf(auth, cookie), undefined);

	const signedIn = await post(
		"/sign-in/email",
		{ email: EMAIL, password: PASSWORD },
		SIGNING_OUT,
	);
	assert.equal(signedIn.status, 200);
	cookie = sessionCookieOf(signedIn);
	assert.equal(await emailOf(auth, cookie), EMAIL);
});

test("a session gives nobody while sign-in is off, or once its person is disabled", async () => {
	assert.equal(await emailOf(await build(false), cookie), undefined);

	file.sqlite.prepare("UPDATE auth_user SET disabled = 1").run();
	assert.equal(await emailOf(auth, cookie), undefined);
});
