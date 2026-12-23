import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { migrateSqlite, openMemorySqlite } from "@remit/drizzle-service/sqlite";

const SET = fileURLToPath(
	new URL("../../../deploy/vps/migrations-sqlite/app", import.meta.url),
);

const before = mkdtempSync(join(tmpdir(), "remit-sign-in-provider-"));
after(() => rmSync(before, { recursive: true, force: true }));

const migrations = readdirSync(SET).sort();
const added = migrations.findIndex((name) =>
	name.endsWith("_sign_in_provider"),
);
for (const name of migrations.slice(0, added)) {
	cpSync(join(SET, name), join(before, name), { recursive: true });
}

const insertAccount = (values: Record<string, string>): string => {
	const row = {
		account_config_id: "cfg-1",
		username: "person@example.com",
		email: "person@example.com",
		auth_type: "oauthMicrosoft",
		synced_services: '["Mail"]',
		granted_scopes: '["https://outlook.office.com/SMTP.Send"]',
		oauth_refresh_token_hash: "refresh-token-ciphertext",
		imap_host: "imap.example.com",
		imap_port: "993",
		imap_tls: "1",
		imap_start_tls: "0",
		is_active: "1",
		connection_state: "authenticated",
		created_at: "1700000000000",
		updated_at: "1700000000000",
		...values,
	};
	return `INSERT INTO account (${Object.keys(row).join(", ")}) VALUES (${Object.values(
		row,
	)
		.map((value) => `'${value}'`)
		.join(", ")})`;
};

describe("the migration that adds the sign-in provider", () => {
	const db = openMemorySqlite();
	after(() => db.close());
	const accounts = () =>
		db.sqlite.prepare("SELECT * FROM account ORDER BY account_id").all();
	const migrate = (migrationsFolder: string) =>
		migrateSqlite(db, {
			migrationsFolder,
			migrationsTable: "__drizzle_migrations_app",
		});

	test("leaves the row of a Microsoft account as it was", () => {
		migrate(before);
		db.exec(insertAccount({ account_id: "acc-1" }));
		db.exec(insertAccount({ account_id: "acc-2" }));
		const held = accounts() as object[];

		migrate(SET);

		assert.deepEqual(
			accounts(),
			held.map((row) => ({ ...row, provider: "", provider_account_id: "" })),
		);
	});

	test("holds one live row for each account at a provider", () => {
		const signedIn = {
			auth_type: "oauth",
			provider: "example",
			provider_account_id: "person-1",
		};
		db.exec(insertAccount({ ...signedIn, account_id: "acc-3" }));

		assert.throws(
			() => db.exec(insertAccount({ ...signedIn, account_id: "acc-4" })),
			/UNIQUE constraint failed/,
		);

		db.exec("UPDATE account SET deleted_at = 1 WHERE account_id = 'acc-3'");
		db.exec(insertAccount({ ...signedIn, account_id: "acc-4" }));
	});
});
