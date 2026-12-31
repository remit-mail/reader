import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	eml,
	FakeImapServer,
} from "@remit/mailbox-service/test-helpers/fake-imap";
import { byIdHeader, findSentCopy } from "./sent-copy.js";

const ID_HEADER = "X-Original-Message-ID";
const SENT = "one@remit.example";
const SEND_STARTED_AT = Date.parse("2026-12-28T12:00:00.500Z");

const minutesLater = (minutes: number): string =>
	new Date(SEND_STARTED_AT + minutes * 60_000).toUTCString();

/** A mail as the server wrote it anew. */
const copy = (headers: Record<string, string> = {}): Buffer =>
	eml(
		{
			"Message-ID": "<new@server.example>",
			[ID_HEADER]: `<${SENT}>`,
			Date: minutesLater(0),
			Subject: "Quarterly numbers",
			...headers,
		},
		`Written anew. ${ID_HEADER}: <${SENT}>`,
	);

const findIn = (...mails: Buffer[]): Promise<number> => {
	const imap = new FakeImapServer();
	imap.addFolder("Sent Items", { attributes: ["\\Sent"] });
	for (const mail of mails) {
		imap.deliver("Sent Items", mail, {
			internalDate: new Date(SEND_STARTED_AT),
		});
	}
	return findSentCopy(
		imap.connection(),
		SENT,
		byIdHeader(ID_HEADER, SEND_STARTED_AT),
	);
};

describe("a copy that the server wrote anew", () => {
	it("is the mail of this send, and not an earlier one with the same id", async () => {
		const earlier = copy({ Date: minutesLater(-1) });

		assert.equal(await findIn(earlier, copy()), 2);
		await assert.rejects(findIn(earlier), /shows no copy/);
	});

	it("is not a mail that only looks like it", async () => {
		await assert.rejects(
			findIn(
				copy({ [ID_HEADER]: "<two@remit.example>" }),
				copy({ [ID_HEADER]: "" }),
				copy({ Date: "" }),
			),
			/shows no copy/,
		);
	});

	it("is found when the server folds the header, or keeps the id", async () => {
		assert.equal(await findIn(copy({ [ID_HEADER]: `\r\n <${SENT}>` })), 1);
		assert.equal(
			await findIn(copy({ "Message-ID": `<${SENT}>`, [ID_HEADER]: "" })),
			1,
		);
	});
});
