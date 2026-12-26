import type {
	AccountMail,
	SyncWarningItem,
	ThreadMessageItem,
} from "@remit/data-ports";

/** The file in the archive that says what the copy holds, and what it doesn't. */
export const ABOUT_COPY = "about-this-copy.txt";

const moment = (at: number): string =>
	`${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

// A subject is as long as its sender made it, and can hold line breaks.
const MAX_FIELD = 200;
const field = (text: string): string =>
	text
		.replace(/[\s\p{Cc}]+/gu, " ")
		.trim()
		.slice(0, MAX_FIELD);

const line = (...fields: string[]): Buffer =>
	Buffer.from(`${fields.map(field).join(" | ")}\n`);

/** One mail that is missing. `listed` is absent until a sync has listed it. */
export const missingMailLine = (
	accountEmail: string,
	{ mailboxPath }: Pick<AccountMail, "mailboxPath">,
	listed:
		| Pick<ThreadMessageItem, "sentDate" | "fromEmail" | "subject">
		| undefined,
): Buffer =>
	listed
		? line(
				accountEmail,
				mailboxPath,
				moment(listed.sentDate),
				listed.fromEmail || "(no sender)",
				listed.subject || "(no subject)",
			)
		: line(accountEmail, mailboxPath, "a mail that Remit was just adding");

/** A mail that no sync could save, so all there is of it is its number. */
export const unsavedMailLine = (
	accountEmail: string,
	mailboxPath: string,
	{ uid, createdAt }: Pick<SyncWarningItem, "uid" | "createdAt">,
): Buffer =>
	line(
		accountEmail,
		mailboxPath,
		`a mail that Remit can't read since ${moment(createdAt)}, number ${uid} on the mail server`,
	);

export const unreadFolderLine = (
	accountEmail: string,
	mailboxPath: string,
	mails: number,
): Buffer =>
	line(
		accountEmail,
		mailboxPath,
		`up to ${mails} mails that Remit hadn't read from the mail server yet`,
	);

/** All of the file but the lines of what is missing, which come after it. */
export const aboutCopy = (
	askedAt: number,
	mails: number,
	missing: number,
	accounts: readonly { email: string; readAt: number | undefined }[],
): string =>
	[
		`A copy of your mail in Remit, asked for on ${moment(askedAt)}.`,
		"",
		`Mails in this copy: ${mails}`,
		`Mails that are missing: ${missing}`,
		"",
		...(missing === 0
			? ["It has all mail that Remit had at that moment."]
			: [
					"The missing mails are listed below, because Remit didn't have them, or their",
					"text, yet. Don't remove them from your mail server. Remit tries to get them",
					"from there again if it can sync the account, so ask for a new copy later.",
					"If a mail is still missing then, save it from your mail server yourself.",
					"It has all other mail that Remit had at that moment.",
				]),
		"Mail that Remit hadn't read from your mail server by then can be missing",
		"without being counted. So can mail that came in later.",
		"",
		"When Remit last read each account from your mail server:",
		...accounts.map(
			({ email, readAt }) =>
				`${field(email)} | ${readAt === undefined ? "not yet" : moment(readAt)}`,
		),
		"",
	].join("\n") + (missing === 0 ? "" : "\n");
