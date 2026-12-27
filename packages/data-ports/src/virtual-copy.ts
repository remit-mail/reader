import { MailboxSpecialUse } from "@remit/domain-enums";
import type { MailboxSummary } from "./types.js";

/**
 * Special-use folders that hold a second copy of mail already reachable through
 * the folder it actually lives in — Gmail's All Mail, Starred and Important. The
 * server's flag decides, because the path is in the language of the person.
 */
const VIRTUAL_COPY_SPECIAL_USE: readonly string[] = [
	MailboxSpecialUse.All,
	MailboxSpecialUse.Flagged,
	MailboxSpecialUse.Important,
];

/**
 * Whether this folder holds mail that also lives in a real folder. Such a
 * folder is a view, not a filing location: seeing a message in it says nothing
 * about where the message was filed, so it neither picks which duplicate a
 * listing drops nor decides where a message lives.
 */
export const isVirtualCopyMailbox = (
	mailbox: Pick<MailboxSummary, "specialUse">,
): boolean =>
	mailbox.specialUse?.some((use) => VIRTUAL_COPY_SPECIAL_USE.includes(use)) ===
	true;

/**
 * Whether a mail that the server erases from this folder is gone for good. An
 * account can file by label, and a mail that loses one label can still
 * be under another one or in All Mail, unless it was in Trash or Junk. The
 * server's own flag decides: a label that a person appointed as Trash is still a
 * label.
 */
export const isGoneOnceErasedFrom = (
	folder: Pick<MailboxSummary, "specialUse">,
	folders: readonly Pick<MailboxSummary, "specialUse">[],
): boolean =>
	!folders.some(isVirtualCopyMailbox) ||
	folder.specialUse?.some(
		(use) => use === MailboxSpecialUse.Trash || use === MailboxSpecialUse.Junk,
	) === true;

/** All Mail, the only folder that has a mail without a label. */
export const isAllMail = ({
	specialUse,
}: Pick<MailboxSummary, "specialUse">): boolean =>
	specialUse?.includes(MailboxSpecialUse.All) === true;
