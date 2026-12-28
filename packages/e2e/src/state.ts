/**
 * What global setup produced, handed to the specs. Written to disk rather than
 * passed in memory because Playwright runs setup in its own process.
 */
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const stateDir = join(dirname(fileURLToPath(import.meta.url)), "..", ".state");

export const storageStatePath = join(stateDir, "storage-state.json");
const runStatePath = join(stateDir, "run.json");
const madePath = join(stateDir, "made.jsonl");

export interface RunState {
	email: string;
	password: string;
	name: string;
	token: string;
	accountId: string;
	inboxId: string;
	/** The IMAP mailbox this run owns. No other run has ever written to it. */
	imapUser: string;
	seededSubjects: string[];
	/** Subject → the category the classifier must assign it (issue #45). */
	classificationExpectations: Array<{
		subject: string;
		expectedCategory: string;
	}>;
	/**
	 * The message seeded into Junk, from a sender who has a display name. Seeded
	 * before the account is connected, like everything else here — mail that
	 * arrives after onboarding does not reach the API on a triggered sync (see
	 * the annotated failure in `sync.spec.ts`), so a spec that appended its own
	 * fixture mid-run would be testing that defect instead of its own subject.
	 *
	 * It lives in Junk, not INBOX, so it stays out of `seededSubjects` and the
	 * exact-count INBOX assertions are unaffected.
	 */
	/**
	 * The INBOX message whose checked DKIM signature names a domain its From
	 * address does not. It is the only seeded message that carries the authenticity
	 * banner, and so the only one whose reading pane offers a "Why?" link.
	 *
	 * One of `seededSubjects` rather than an addition to them, like the
	 * pre-flagged message: ordinary inbox mail with one extra signal on it.
	 */
	dkimMismatchSubject: string;
	dkimMismatchFromDomain: string;
	dkimMismatchSigningDomain: string;
	spamSubject: string;
	spamSenderEmail: string;
	/**
	 * The INBOX message appended with `\Flagged` already set, before the account
	 * existed. It is part of `seededSubjects` — ordinary INBOX mail in every
	 * other respect — and named separately only so a spec can tell it apart.
	 *
	 * The star has to survive the FIRST sync of the message, which is a path
	 * that runs once and cannot be replayed by flagging it later (issue #44).
	 */
	preFlaggedSubject: string;
	/**
	 * A starred message filed outside INBOX, in Sent. Seeded pre-onboarding for
	 * the reason given above for the spam fixture, and in Sent rather than Junk
	 * or Trash because those are excluded from the starred scope by design.
	 *
	 * Not in INBOX, so it stays out of `seededSubjects` and the exact-count
	 * INBOX assertions are unaffected.
	 */
	starredElsewhereSubject: string;
}

export const writeRunState = (state: RunState): void => {
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(runStatePath, JSON.stringify(state, null, 2));
};

export const readRunState = (): RunState =>
	JSON.parse(readFileSync(runStatePath, "utf8")) as RunState;

export const ensureStateDir = (): void => {
	mkdirSync(stateDir, { recursive: true });
};

/** A login or a mailbox that a run made on a Remit that stays. */
export type Made =
	| { kind: "login"; email: string; password: string }
	| { kind: "mailbox"; user: string };

const remember = (made: Made): void => {
	if (!process.env.E2E_ORIGIN) return;
	ensureStateDir();
	appendFileSync(madePath, `${JSON.stringify(made)}\n`);
};

export const rememberLogin = (email: string, password: string): void =>
	remember({ kind: "login", email, password });

export const rememberMailbox = (user: string): void =>
	remember({ kind: "mailbox", user });

/** Everything made since the last cleanup, also by a run that was broken off. */
export const takeMade = (): Made[] => {
	if (!existsSync(madePath)) return [];
	const lines = readFileSync(madePath, "utf8").trimEnd().split("\n");
	rmSync(madePath);
	return lines.map((line) => JSON.parse(line) as Made);
};
