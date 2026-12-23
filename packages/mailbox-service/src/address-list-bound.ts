import type { ImapEnvelope } from "./types.js";

/** What an address takes beside its text, when it is read and when it is stored. */
const ADDRESS_BYTES = 200;
/** How much of the addresses of one mail is read: about 2,000 plain ones. */
export const MAIL_ADDRESS_BYTES = 512 * 1024;
/** How much one sync round stores: about 40,000 plain ones, or 20 mails at their bound. */
export const ROUND_ADDRESS_BYTES = 10 * 1024 * 1024;
/** How long one part of an address may be: its name, its mailbox or its host. */
export const ADDRESS_PART_BYTES = 4 * 1024;

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const SPACE = 0x20;
const QUOTE = 0x22;
const LIST_OPEN = 0x28;
const LIST_CLOSE = 0x29;
const DIGIT_0 = 0x30;
const DIGIT_9 = 0x39;
const BACKSLASH = 0x5c;
const SIZE_OPEN = 0x7b;
const SIZE_CLOSE = 0x7d;

const ROW = /^\* \d+ FETCH \($/i;
const LONGEST_ROW_START = "* 4294967295 FETCH (".length;

/** An address is `(name route mailbox host)`. */
const HOST = 4;
const NO_VALUE = "NIL";
const NO_HOST = /^(?:NIL|"")$/i;

/** What the addresses of a mail take of a round. */
export const addressBytesOf = (envelope: ImapEnvelope | undefined): number => {
	if (!envelope) return 0;
	const { from, sender, replyTo, to, cc, bcc } = envelope;
	return [from, sender, replyTo, to, cc, bcc]
		.flat()
		.reduce(
			(bytes, { name, mailbox, host }) =>
				bytes +
				ADDRESS_BYTES +
				(name?.length ?? 0) +
				mailbox.length +
				host.length,
			0,
		);
};

interface List {
	/** Its place in the list around it. */
	at: number;
	items: number;
	/** Its first two items are no lists, as in an envelope or a single body part. */
	startsWithText: boolean;
	kind: "Plain" | "Addresses" | "Address";
}

/**
 * Keeps the addresses in the answers of a mail server within a bound, while the
 * answers come in and before anything reads them. Everything else passes as it is.
 *
 * - The envelope of a mail keeps its first addresses up to the bound, the sender
 *   first.
 * - A part of an address that is too long becomes NIL, so a sender with a very
 *   long name keeps its address.
 * - An address without a host is only the start or the end of a group. Nothing
 *   reads those, so they are left out and do not count.
 * - The structure of a mail holds the envelope of every message attached to it.
 *   Nothing reads their addresses, so they are left out.
 */
export class AddressListBound {
	/** The sequence numbers of the mails that lost an address to the bound. */
	readonly cutRows = new Set<number>();

	private line: "Start" | "Row" | "Other" = "Start";
	private lineStart = "";
	private lists: List[] = [];
	private token: "None" | "Atom" | "Quoted" = "None";
	private isEscaped = false;

	/** The `{size}` that ends a line when that many raw bytes follow. */
	private sizeMark: "None" | "Open" | "Digits" | "Closed" | "Ended" = "None";
	private size = 0;
	private rawBytesLeft = 0;

	private out = Buffer.alloc(0);
	private length = 0;
	/** Where the address being read starts in `out`; it goes out once it is whole. */
	private addressStart: number | undefined;
	/** Where the part being read starts in `out`, while an address is read. */
	private partStart: number | undefined;
	private isPartTooLong = false;
	private hasHost = false;
	private mailBytesLeft = 0;

	read(chunk: Buffer): Buffer {
		if (
			this.addressStart === undefined &&
			this.rawBytesLeft >= chunk.length &&
			chunk.length > 0
		) {
			this.rawBytesLeft -= chunk.length;
			return chunk;
		}

		const held = this.out;
		this.out = Buffer.allocUnsafe(held.length + chunk.length);
		held.copy(this.out);
		this.length = held.length;

		for (let at = 0; at < chunk.length; ) {
			if (this.rawBytesLeft > 0) {
				const end = Math.min(chunk.length, at + this.rawBytesLeft);
				this.rawBytesLeft -= end - at;
				if (!this.isPartTooLong) {
					this.length += chunk.copy(this.out, this.length, at, end);
				}
				if (this.rawBytesLeft === 0) this.endItem();
				at = end;
				continue;
			}
			this.readByte(chunk[at]);
			at += 1;
		}

		const end = this.addressStart ?? this.length;
		const ready = this.out.subarray(0, end);
		this.out = Buffer.from(this.out.subarray(end, this.length));
		if (this.addressStart !== undefined) this.addressStart = 0;
		if (this.partStart !== undefined) this.partStart -= end;
		return ready;
	}

	private readByte(byte: number): void {
		if (byte === LINE_FEED) {
			this.endLine();
			return;
		}
		this.readSizeMark(byte);
		if (this.line === "Row") {
			this.readRowByte(byte);
			return;
		}
		this.write(byte);
		if (this.line === "Start") this.readLineStart(byte);
	}

	private readLineStart(byte: number): void {
		this.lineStart += String.fromCharCode(byte);
		if (ROW.test(this.lineStart)) {
			this.line = "Row";
			this.lists = [{ at: 0, items: 0, startsWithText: false, kind: "Plain" }];
			this.mailBytesLeft = MAIL_ADDRESS_BYTES;
		} else if (this.lineStart.length >= LONGEST_ROW_START) {
			this.line = "Other";
		}
	}

	private readSizeMark(byte: number): void {
		const isInSize = this.sizeMark === "Open" || this.sizeMark === "Digits";
		if (byte === SIZE_OPEN) {
			this.sizeMark = "Open";
			this.size = 0;
		} else if (isInSize && byte >= DIGIT_0 && byte <= DIGIT_9) {
			this.sizeMark = "Digits";
			this.size = this.size * 10 + (byte - DIGIT_0);
		} else if (this.sizeMark === "Digits" && byte === SIZE_CLOSE) {
			this.sizeMark = "Closed";
		} else if (this.sizeMark === "Closed" && byte === CARRIAGE_RETURN) {
			this.sizeMark = "Ended";
		} else {
			this.sizeMark = "None";
		}
	}

	private endLine(): void {
		const isRawNext = this.sizeMark === "Closed" || this.sizeMark === "Ended";
		this.sizeMark = "None";
		if (isRawNext) {
			this.write(LINE_FEED);
			this.token = "None";
			this.rawBytesLeft = this.size;
			if (this.rawBytesLeft === 0) this.endItem();
			else if (this.rawBytesLeft > ADDRESS_PART_BYTES) this.shortenPart();
			return;
		}
		this.line = "Start";
		this.lineStart = "";
		this.lists = [];
		this.token = "None";
		this.isEscaped = false;
		this.addressStart = undefined;
		this.partStart = undefined;
		this.isPartTooLong = false;
		this.write(LINE_FEED);
	}

	private readRowByte(byte: number): void {
		if (this.token === "Quoted") {
			this.write(byte);
			if (this.isEscaped) this.isEscaped = false;
			else if (byte === BACKSLASH) this.isEscaped = true;
			else if (byte === QUOTE) this.endItem();
			return;
		}
		if (this.token === "Atom" && (byte === SPACE || byte === LIST_CLOSE)) {
			this.endItem();
		}
		switch (byte) {
			case SPACE:
				if (this.lists.at(-1)?.kind !== "Addresses") this.write(byte);
				return;
			case LIST_OPEN:
				this.openList();
				return;
			case LIST_CLOSE:
				this.closeList();
				return;
		}
		if (this.token === "None") {
			this.startItem();
			this.token = byte === QUOTE ? "Quoted" : "Atom";
		}
		this.write(byte);
	}

	private startItem(): void {
		const list = this.lists.at(-1);
		if (!list) return;
		list.items += 1;
		if (list.kind === "Address") this.partStart = this.length;
	}

	private endItem(): void {
		this.token = "None";
		const list = this.lists.at(-1);
		if (list?.kind !== "Address") return;
		this.isPartTooLong = false;
		if (list.items === HOST) {
			const host = this.out.toString("latin1", this.partStart, this.length);
			this.hasHost = !NO_HOST.test(host);
		}
		this.partStart = undefined;
	}

	private openList(): void {
		const parent = this.lists.at(-1);
		const at = parent?.items ?? 0;
		const envelope = this.lists.at(-2);
		if (
			parent?.kind === "Plain" &&
			at === 0 &&
			this.lists.length > 2 &&
			envelope?.startsWithText &&
			parent.at >= 2 &&
			parent.at <= 7
		) {
			parent.kind = "Addresses";
		}
		this.startItem();
		if (parent && at < 2) parent.startsWithText = false;
		const isAddress = parent?.kind === "Addresses";
		if (isAddress) {
			this.addressStart = this.length;
			this.hasHost = false;
		}
		this.write(LIST_OPEN);
		this.lists.push({
			at,
			items: 0,
			startsWithText: true,
			kind: isAddress ? "Address" : "Plain",
		});
	}

	private closeList(): void {
		this.write(LIST_CLOSE);
		const closed = this.lists.pop();
		if (closed?.kind === "Address") this.endAddress();
		else this.endItem();
	}

	private endAddress(): void {
		const start = this.addressStart ?? this.length;
		const bytes = this.length - start + ADDRESS_BYTES;
		const isOfThisMail = this.lists.length === 3;
		const isRead = isOfThisMail && this.hasHost;
		if (isRead && bytes <= this.mailBytesLeft) {
			this.mailBytesLeft -= bytes;
		} else {
			this.length = start;
			if (isRead)
				this.cutRows.add(Number.parseInt(this.lineStart.slice(2), 10));
		}
		this.addressStart = undefined;
	}

	private write(byte: number): void {
		if (this.isPartTooLong) return;
		this.out[this.length] = byte;
		this.length += 1;
		if (
			this.partStart !== undefined &&
			this.length - this.partStart > ADDRESS_PART_BYTES
		) {
			this.shortenPart();
		}
	}

	private shortenPart(): void {
		if (this.partStart === undefined || this.isPartTooLong) return;
		this.length =
			this.partStart + this.out.write(NO_VALUE, this.partStart, "latin1");
		this.isPartTooLong = true;
	}
}
