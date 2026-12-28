import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
	AccountAuthType,
	AccountService,
	ConnectionState,
} from "@remit/domain-enums";
import {
	type RunningFakeMicrosoft,
	startFakeMicrosoft,
} from "@remit/fake-microsoft";
import {
	describeProviderMail,
	openProviderMail,
	type ProviderMail,
} from "@remit/imap-worker/test-helpers/provider-mail";
import {
	mail as letter,
	type World,
} from "@remit/imap-worker/test-helpers/test-world";
import { connectProvider } from "@remit/mail-oauth-service";
import { microsoftPlugin } from "./provider.js";

const PERSON = "ada@example.com";
const DAY = 24 * 60 * 60;

const start = async () => {
	const microsoft = await startFakeMicrosoft();
	await microsoft.addAccount({ email: PERSON, id: "ada" });
	const { imap, smtp } = await microsoft.mailServers();
	const listed = connectProvider(
		microsoftPlugin,
		{
			clientId: microsoft.client.id,
			clientSecret: microsoft.client.secret,
			redirectUri: "https://remit.example/callback",
			services: [AccountService.Mail],
		},
		{
			authorizationEndpoint: `${microsoft.origin}/common/oauth2/v2.0/authorize`,
			tokenEndpoint: `${microsoft.origin}/common/oauth2/v2.0/token`,
			imapServer: imap,
			smtpServer: smtp,
		},
	);
	return { listed, standIn: microsoft };
};

describeProviderMail("Outlook", PERSON, start);

describe("a Microsoft account", () => {
	let microsoft: RunningFakeMicrosoft;
	let mail: ProviderMail;

	before(async () => {
		const { listed, standIn } = await start();
		microsoft = standIn;
		mail = await openProviderMail(listed, standIn, PERSON);
	});
	after(() => mail.close());

	const accountOf = ({ client, account }: World) =>
		client.account.get(account.accountId);

	for (const server of ["imap", "smtp"] as const) {
		it(`keeps its app password while Microsoft has ${server} off`, async () => {
			const w = await mail.withAppPassword();
			await microsoft.switchServer(PERSON, server, false);

			const outcome = await mail.signIn(w);

			await microsoft.switchServer(PERSON, server, true);
			assert.deepEqual(outcome, { kind: "Refused", code: "mail_login_failed" });
			assert.equal((await accountOf(w)).authType, AccountAuthType.Password);
		});
	}

	it("is added while Microsoft has only smtp off, and not while it has imap off", async () => {
		const w = await mail.withAppPassword();
		await w.client.account.delete(w.account.accountId);
		const accounts = () =>
			w.client.account.listAllByAccountConfig(w.account.accountConfigId);
		const before = await accounts();
		await microsoft.switchServer(PERSON, "imap", false);

		const refused = await mail.signIn(w);

		assert.deepEqual(refused, { kind: "Refused", code: "mail_login_failed" });
		assert.deepEqual(await accounts(), before);

		await microsoft.switchServer(PERSON, "imap", true);
		await microsoft.switchServer(PERSON, "smtp", false);

		const added = await mail.signIn(w);
		// It has mail already, so signing in again asks nothing of the servers.
		await microsoft.switchServer(PERSON, "imap", false);
		const again = await mail.signIn(w);

		await microsoft.switchServer(PERSON, "imap", true);
		await microsoft.switchServer(PERSON, "smtp", true);
		assert.equal(added.kind, "Connected");
		assert.equal(again.kind, "Connected");
		assert.equal((await accounts()).length, before.length + 1);
	});

	it("has sent a mail, also when Microsoft files no copy", async () => {
		const w = await mail.withAppPassword();
		await mail.signIn(w);
		await microsoft.saveSentCopies(PERSON, false);
		const { file, staysSent, copies } = await mail.sends(w);

		await assert.rejects(file(1), /shows no copy/);
		await assert.rejects(file(2), /shows no copy/);
		await file(3);

		await microsoft.saveSentCopies(PERSON, true);
		assert.equal(await copies(), 1);
		await staysSent();
	});

	it("goes on for longer than a refresh token lasts, when it is used in between", async () => {
		const w = await mail.withAppPassword();
		const inbox = await w.folder("INBOX");
		await mail.signIn(w);

		for (let uses = 0; uses < 2; uses += 1) {
			await microsoft.passTime(80 * DAY);
			await mail.sync(w, inbox);
		}

		assert.notEqual(
			(await accountOf(w)).connectionState,
			ConnectionState.ReauthRequired,
		);
	});

	it("reads on after a new sign-in, when Microsoft ended the one before", async () => {
		const w = await mail.withAppPassword();
		const inbox = await w.folder("INBOX");
		await mail.signIn(w);
		await microsoft.endSignIn(PERSON);
		w.imap.deliver("INBOX", letter("<new@example.com>"));
		const mailsHere = async () =>
			(await w.client.message.listAllByMailbox(inbox.mailboxId)).length;

		await mail.sync(w, inbox);

		const ended = await accountOf(w);
		assert.equal(ended.connectionState, ConnectionState.ReauthRequired);
		assert.equal(await mailsHere(), 0);

		const outcome = await mail.signIn(w);
		await mail.sync(w, inbox);

		assert.equal(outcome.kind, "Connected");
		assert.match((await accountOf(w)).providerAccountId, /\/ada$/);
		assert.equal(await mailsHere(), 1);
	});
});
