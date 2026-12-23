/**
 * `mailparser`'s `simpleParser` populates `partId` on every entry in
 * `parsed.attachments[]` at runtime (set inside `mail-parser.js:860`), but
 * the field is missing from `@types/mailparser`. Format is the IMAP
 * dot-numbered path (`"1"`, `"2.2.2"`, `"3"`) — the same shape mime-walker
 * writes to `BodyPart.partPath`. The body-part mapper uses it as the
 * primary structural pairing signal.
 */
declare module "mailparser" {
	interface Attachment {
		partId?: string;
	}
	interface ParsedMail {
		/** Whether `text` was made from the HTML, because the sender wrote none. */
		isTextFromHtml?: boolean;
	}
	/**
	 * Not mailparser options: mailparser hands its options to its MIME splitter,
	 * mailsplit. `ignoreEmbedded` keeps a message/rfc822 part one leaf, and a
	 * part with more than `maxHeadSize` bytes of headers is refused.
	 */
	interface MailParserOptions {
		ignoreEmbedded?: boolean;
		maxHeadSize?: number;
	}
}

export {};
