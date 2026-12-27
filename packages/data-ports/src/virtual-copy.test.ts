import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MailboxItem } from "./types.js";
import { isVirtualCopyMailbox } from "./virtual-copy.js";

const mailbox = (fullPath: string, specialUse?: string[]): MailboxItem =>
	({
		mailboxId: `mbx-${fullPath}`,
		fullPath,
		...(specialUse ? { specialUse } : {}),
	}) as MailboxItem;

describe("which folders hold a second copy of mail that lives elsewhere", () => {
	it("reads the special-use the server advertises", () => {
		assert.equal(
			isVirtualCopyMailbox(mailbox("[Google Mail]/Alle Nachrichten", ["All"])),
			true,
		);
		assert.equal(isVirtualCopyMailbox(mailbox("Pinned", ["Flagged"])), true);
		assert.equal(isVirtualCopyMailbox(mailbox("Urgent", ["Important"])), true);
	});

	it("reads an ordinary folder as the place mail lives", () => {
		assert.equal(isVirtualCopyMailbox(mailbox("INBOX")), false);
		assert.equal(isVirtualCopyMailbox(mailbox("Rubbish", ["Junk"])), false);
	});
});
