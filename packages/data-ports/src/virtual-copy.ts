import { MailboxSpecialUse } from "@remit/domain-enums";
import type { MailboxSummary } from "./types.js";

/**
 * Special-use folders that hold a second copy of mail already reachable through
 * the folder it actually lives in — Gmail's All Mail, Starred and Important.
 */
const VIRTUAL_COPY_SPECIAL_USE: readonly string[] = [
	MailboxSpecialUse.All,
	MailboxSpecialUse.Flagged,
	MailboxSpecialUse.Important,
];

/**
 * Well-known Gmail virtual paths, for servers that do not advertise the
 * special-use attribute. Whole path, never a prefix — a user's own
 * `Starred ideas` folder is real mail.
 */
const VIRTUAL_COPY_FULL_PATHS: readonly string[] = [
	"[gmail]/all mail",
	"[gmail]/starred",
	"[gmail]/important",
];

/**
 * Whether this folder holds mail that also lives in a real folder. Such a
 * folder is a view, not a filing location: seeing a message in it says nothing
 * about where the message was filed, so it neither picks which duplicate a
 * listing drops nor decides where a message lives.
 */
export const isVirtualCopyMailbox = (
	mailbox: Pick<MailboxSummary, "fullPath" | "specialUse">,
): boolean =>
	mailbox.specialUse?.some((use) => VIRTUAL_COPY_SPECIAL_USE.includes(use)) ===
		true || VIRTUAL_COPY_FULL_PATHS.includes(mailbox.fullPath.toLowerCase());

const LABEL_ACCOUNT_PATH = /^\[(gmail|google mail)\]/i;

/** Whether this folder belongs to an account that files by label, also when no view is listed. */
export const isLabelAccountFolder = (
	folder: Pick<MailboxSummary, "fullPath" | "specialUse">,
): boolean =>
	isVirtualCopyMailbox(folder) || LABEL_ACCOUNT_PATH.test(folder.fullPath);

/**
 * Whether a mail that the server erases from this folder is gone for good. An
 * account can file by label, and a mail that loses one label can still
 * be under another one or in All Mail, unless it was in Trash or Junk. The
 * server's own flag decides: a label that a person appointed as Trash is still a
 * label.
 */
export const isGoneOnceErasedFrom = (
	folder: Pick<MailboxSummary, "specialUse">,
	folders: readonly Pick<MailboxSummary, "fullPath" | "specialUse">[],
): boolean =>
	!folders.some(isLabelAccountFolder) ||
	folder.specialUse?.some(
		(use) => use === MailboxSpecialUse.Trash || use === MailboxSpecialUse.Junk,
	) === true;

/** All Mail, the only folder that has a mail without a label. */
export const isAllMail = ({
	fullPath,
	specialUse,
}: Pick<MailboxSummary, "fullPath" | "specialUse">): boolean =>
	specialUse?.includes(MailboxSpecialUse.All) === true ||
	fullPath.toLowerCase() === "[gmail]/all mail";
