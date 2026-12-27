import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	bareMessageId,
	base36uuidv5,
	deriveAccountConfigId,
	deriveAddressId,
	deriveBodyPartId,
	deriveCalendarId,
	deriveCalendarObjectId,
	deriveCalendarSuggestionId,
	deriveCopyMessageId,
	deriveCopyMessageIds,
	deriveEnvelopeId,
	deriveJunkRescueId,
	deriveKeyedDraftId,
	deriveMessageId,
	deriveQuarantineId,
	deriveSightedMessageId,
	deriveSyncWarningId,
	deriveThreadId,
	normalizeCalendarUrlSegment,
	quarantineMessageIdHash,
	REMIT_NAMESPACE,
	ROOT_PART_PATH,
	wireMessageId,
} from "./id.js";

const ACCOUNT = "acct-1";
const MAILBOX = "mbx-1";

describe("deriveQuarantineId", () => {
	it("is stable for the same message", () => {
		assert.equal(
			deriveQuarantineId(ACCOUNT, MAILBOX, 1_700_000_000, 40217),
			deriveQuarantineId(ACCOUNT, MAILBOX, 1_700_000_000, 40217),
		);
	});

	it("separates the same uid across a UIDVALIDITY bump", () => {
		// A mailbox keeps its mailboxId when the server bumps UIDVALIDITY, so
		// without this the stale entry would name the new message and suppress
		// it from a sync round — losing mail rather than a diagnostic.
		assert.notEqual(
			deriveQuarantineId(ACCOUNT, MAILBOX, 1_700_000_000, 40217),
			deriveQuarantineId(ACCOUNT, MAILBOX, 1_700_000_001, 40217),
		);
	});

	it("separates mailboxes and accounts", () => {
		const base = deriveQuarantineId(ACCOUNT, MAILBOX, 1, 40217);
		assert.notEqual(base, deriveQuarantineId(ACCOUNT, "mbx-2", 1, 40217));
		assert.notEqual(base, deriveQuarantineId("acct-2", MAILBOX, 1, 40217));
	});
});

describe("deriveCopyMessageId", () => {
	const SOURCE = deriveMessageId(ACCOUNT, "<abc@example.com>");
	const DEST = "mbx-archive";

	it("is stable for the same source and destination (idempotent copy)", () => {
		assert.equal(
			deriveCopyMessageId(SOURCE, DEST),
			deriveCopyMessageId(SOURCE, DEST),
		);
	});

	it("separates a copy of one mail into two folders", () => {
		assert.notEqual(
			deriveCopyMessageId(SOURCE, DEST),
			deriveCopyMessageId(SOURCE, "mbx-other"),
		);
	});

	it("separates copies of two different mails into one folder", () => {
		assert.notEqual(
			deriveCopyMessageId(SOURCE, DEST),
			deriveCopyMessageId(deriveMessageId(ACCOUNT, "<xyz@example.com>"), DEST),
		);
	});

	it("never equals the folder-independent id sync derives", () => {
		// Sync keys a message on deriveMessageId; the copy id folds in the
		// destination mailbox, so the two can never collide.
		assert.notEqual(deriveCopyMessageId(SOURCE, DEST), SOURCE);
	});
});

describe("quarantineMessageIdHash", () => {
	it("hashes a real Message-ID to a pinned sha256 value", () => {
		const hash = quarantineMessageIdHash("<abc@example.com>");
		assert.match(hash ?? "", /^sha256:[0-9a-f]{64}$/);
		assert.equal(hash, quarantineMessageIdHash("<abc@example.com>"));
	});

	it("distinguishes different Message-IDs", () => {
		assert.notEqual(
			quarantineMessageIdHash("<a@example.com>"),
			quarantineMessageIdHash("<b@example.com>"),
		);
	});

	it("refuses to hash a Message-ID the sync path never had", () => {
		// The sync path coerces a missing Message-ID to "". Hashing that would
		// give every such message one shared hash and correlate unrelated
		// reports — the opposite of what the field is for.
		for (const absent of [undefined, "", "   ", "<>"]) {
			assert.equal(quarantineMessageIdHash(absent), undefined);
		}
	});
});

describe("normalizeCalendarUrlSegment", () => {
	it("folds a segment to the one form the id and the stored column share", () => {
		assert.equal(
			normalizeCalendarUrlSegment("  Work-Calendar "),
			"work-calendar",
		);
	});
});

describe("deriveCalendarId", () => {
	it("resolves a DAV path segment case-insensitively", () => {
		assert.equal(
			deriveCalendarId(ACCOUNT, "Work"),
			deriveCalendarId(ACCOUNT, "work"),
		);
	});

	it("derives from the folded segment, so a stored segment resolves to its own id", () => {
		assert.equal(
			deriveCalendarId(ACCOUNT, " Work "),
			deriveCalendarId(ACCOUNT, normalizeCalendarUrlSegment(" Work ")),
		);
	});

	it("separates the same segment across two account configs", () => {
		assert.notEqual(
			deriveCalendarId(ACCOUNT, "default"),
			deriveCalendarId("acct-2", "default"),
		);
	});
});

describe("deriveCalendarObjectId", () => {
	it("is stable for the same resource", () => {
		assert.equal(
			deriveCalendarObjectId("cal-1", "event.ics"),
			deriveCalendarObjectId("cal-1", "event.ics"),
		);
	});

	it("separates the same resource name across two collections", () => {
		assert.notEqual(
			deriveCalendarObjectId("cal-1", "event.ics"),
			deriveCalendarObjectId("cal-2", "event.ics"),
		);
	});

	it("keeps a resource name case-sensitive, unlike a collection segment", () => {
		// A resource name is the literal last path segment a client PUT to, and
		// CalDAV lets two resources in one collection differ only by case. Folding
		// it would merge them into one row and lose the second.
		assert.notEqual(
			deriveCalendarObjectId("cal-1", "Event.ics"),
			deriveCalendarObjectId("cal-1", "event.ics"),
		);
	});
});

describe("deriveCalendarSuggestionId", () => {
	const MESSAGE = "msg-1";
	const PART = "part-1";
	const UID = "invite@example.com";

	it("converges a re-read of the same message on one row", () => {
		assert.equal(
			deriveCalendarSuggestionId(MESSAGE, PART, UID),
			deriveCalendarSuggestionId(MESSAGE, PART, UID),
		);
	});

	it("keeps two invitations in one message apart", () => {
		assert.notEqual(
			deriveCalendarSuggestionId(MESSAGE, PART, UID),
			deriveCalendarSuggestionId(MESSAGE, "part-2", UID),
		);
	});

	it("gives a revision its own row, so the superseded card survives", () => {
		// A later message carrying the same UID is a second suggestion, never an
		// overwrite of the first: the older message keeps its card and the user
		// can see which revision replaced which.
		assert.notEqual(
			deriveCalendarSuggestionId(MESSAGE, PART, UID),
			deriveCalendarSuggestionId("msg-2", PART, UID),
		);
	});

	it("separates two events sent as one part", () => {
		assert.notEqual(
			deriveCalendarSuggestionId(MESSAGE, PART, UID),
			deriveCalendarSuggestionId(MESSAGE, PART, "other@example.com"),
		);
	});
});

describe("deriveThreadId", () => {
	const ROOT = "<root@example.com>";

	// #1017: the account is not part of the name, so every mailbox connected to
	// one config resolves the same root header to one conversation. Keyed on the
	// account, a reply sent from the second account opened a thread of its own.
	it("gives one root header one thread across the accounts of a config", () => {
		assert.equal(deriveThreadId("cfg-1", ROOT), deriveThreadId("cfg-1", ROOT));
	});

	it("separates two account configs holding the same conversation", () => {
		assert.notEqual(
			deriveThreadId("cfg-1", ROOT),
			deriveThreadId("cfg-2", ROOT),
		);
	});

	it("separates two conversations under one config", () => {
		assert.notEqual(
			deriveThreadId("cfg-1", ROOT),
			deriveThreadId("cfg-1", "<other@example.com>"),
		);
	});
});

describe("derived ids are stored primary keys: a changed value orphans every row already written and needs a migration, never a new expectation here", () => {
	const ACCOUNT = "account-golden";
	const ACCOUNT_CONFIG = "account-config-golden";
	const MESSAGE = "message-golden";
	const MAILBOX = "mailbox-golden";
	it("REMIT_NAMESPACE is the seed of every derived id and can never change", () => {
		assert.equal(REMIT_NAMESPACE, "9e89694d-214b-4d9b-99f5-214b4d9b99f5");
	});

	it("base36uuidv5 pins the encoding every derivation below is built on", () => {
		assert.equal(
			base36uuidv5("golden-seed", REMIT_NAMESPACE),
			"67hxxs95ofdk5frbprqyrgwmo",
		);
	});

	it("deriveAccountConfigId pins the account config a user id maps to", () => {
		assert.equal(
			deriveAccountConfigId("golden-cognito-sub"),
			"97h2fhd0c32ocenk6ju12oxto",
		);
	});

	it("deriveAddressId pins the address primary key, lowercased email included", () => {
		assert.equal(
			deriveAddressId(ACCOUNT, "Golden.User@Example.COM"),
			"dzu01kz6aj1ro8fr8l375tfbr",
		);
	});

	it("deriveMessageId pins the message primary key", () => {
		assert.equal(
			deriveMessageId(ACCOUNT, "<golden@example.com>"),
			"bfthbm5n4279aacb5a1q1c94h",
		);
	});

	it("deriveSightedMessageId pins the key of a message its Message-ID cannot name", () => {
		assert.equal(
			deriveSightedMessageId(ACCOUNT, MAILBOX, 1_700_000_000, 40217),
			"8c2ct30xb90986g7daj9mr8a5",
		);
	});

	it("deriveCopyMessageId pins the key of a message copied into another folder", () => {
		assert.equal(
			deriveCopyMessageId(MESSAGE, MAILBOX),
			"43cwqvpfh4o1fcbmaciabmqo3",
		);
	});

	it("deriveCopyMessageIds starts with that key and pins the next one", () => {
		const ids = deriveCopyMessageIds(MESSAGE, MAILBOX);
		assert.equal(ids[0], deriveCopyMessageId(MESSAGE, MAILBOX));
		assert.equal(ids[1], "43cwqvpfh4o1fcbmaciabmqo4");
	});

	it("deriveCopyMessageIds gives ten ids of 25 digits, whatever the first ends in", () => {
		const ids = Array.from({ length: 100 }, (_, at) =>
			deriveCopyMessageIds(MESSAGE, `${MAILBOX}${at}`),
		).flat();
		assert.equal(new Set(ids).size, 1000);
		assert.ok(ids.every((id) => /^[0-9a-z]{25}$/.test(id)));
	});

	it("deriveThreadId pins the thread primary key, keyed on the account config, lowercased root header included", () => {
		assert.equal(
			deriveThreadId(ACCOUNT_CONFIG, "<Golden.Root@Example.COM>"),
			"3tl03sgy85b60rfb15u6vtiex",
		);
	});

	it("deriveEnvelopeId pins the envelope primary key", () => {
		assert.equal(deriveEnvelopeId(MESSAGE), "f1bngysevoxuqt625rd5hvtzt");
	});

	it("ROOT_PART_PATH is baked into stored body part keys and S3 keys", () => {
		assert.equal(ROOT_PART_PATH, "0");
	});

	it("deriveBodyPartId pins the body_part primary key", () => {
		assert.equal(deriveBodyPartId(MESSAGE, "1.2"), "363nl1jzgh77ki2ojk1hqvxxe");
	});

	it("deriveQuarantineId pins the quarantine primary key", () => {
		assert.equal(
			deriveQuarantineId(ACCOUNT, MAILBOX, 1_700_000_000, 40217),
			"4xg2y7x2j7nmvy0wtwgdq8b8p",
		);
	});

	it("deriveJunkRescueId pins the junk_rescue primary key", () => {
		assert.equal(
			deriveJunkRescueId(ACCOUNT, "<golden@example.com>"),
			"apyffrsl122oyn03sl1xv5tok",
		);
	});

	it("deriveKeyedDraftId pins the id of a draft made with a key", () => {
		assert.equal(
			deriveKeyedDraftId(ACCOUNT, "golden-draft-key"),
			"1990mm2s0zjkf0i4h2vis40ux",
		);
	});

	it("deriveSyncWarningId pins the sync_warning primary key for each stage", () => {
		assert.equal(
			deriveSyncWarningId(ACCOUNT, MAILBOX, 1_700_000_000, 40217, "Header"),
			"06rmyszwoq2ub71aifrp5bohf",
		);
		assert.equal(
			deriveSyncWarningId(ACCOUNT, MAILBOX, 1_700_000_000, 40217, "Body"),
			"3os2r6k0myksa430iuqwydl06",
		);
	});

	it("deriveCalendarId pins the calendar primary key, lowercased segment included", () => {
		assert.equal(
			deriveCalendarId(ACCOUNT, "Work-Calendar"),
			"ckygmpewwbyhzkrjs6ui29iuw",
		);
	});

	it("deriveCalendarId pins the key of the default collection every account is provisioned", () => {
		assert.equal(
			deriveCalendarId(ACCOUNT, "default"),
			"bg614rmeq926iyti6npylfzja",
		);
	});

	it("deriveCalendarObjectId pins the calendar_object primary key, resource name case intact", () => {
		assert.equal(
			deriveCalendarObjectId("calendar-golden", "golden-event.ics"),
			"aklxxezhc8icpuewggz983okb",
		);
	});

	it("deriveCalendarSuggestionId pins the calendar_suggestion primary key", () => {
		assert.equal(
			deriveCalendarSuggestionId(
				MESSAGE,
				"bodypart-golden",
				"golden-invite@example.com",
			),
			"1pesdr3fl02uyoz5k1qrfik3e",
		);
	});

	it("quarantineMessageIdHash pins the stored Message-ID hash that correlates reports", () => {
		assert.equal(
			quarantineMessageIdHash("<golden@example.com>"),
			"sha256:5e888fd63760269e96a61e1a09b83ddec28556d0e3cda7e480897e58c8e6a2f5",
		);
	});
});

describe("a Message-ID however it is bracketed", () => {
	it("is one bare id and one wire spelling", () => {
		for (const spelling of [
			"x@remit.test",
			"<x@remit.test>",
			" <<x@remit.test>> ",
		]) {
			assert.equal(bareMessageId(spelling), "x@remit.test");
			assert.equal(wireMessageId(spelling), "<x@remit.test>");
		}
	});
});
