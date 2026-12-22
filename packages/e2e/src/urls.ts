/**
 * URL shapes the specs wait on.
 *
 * The four lists are siblings under `/mail`, so a bare `\/mail\/[a-z0-9]+`
 * matches `/mail/inbox` as readily as a folder — a wait written that way is
 * already satisfied there and lets a spec go on clicking rows in the
 * wrong list. These exclude the literal lists.
 */

/**
 * A folder: `/mail/<mailboxId>`, never one of the named lists. The lookahead
 * spans a whole segment, so a folder genuinely named `inboxes` still counts.
 */
export const MAILBOX_URL =
	/\/mail\/(?!(?:inbox|flagged|outbox)(?:[/?#]|$))[^/?#]+/;

/** The unified inbox, where `/mail` and `/` both land. */
export const UNIFIED_INBOX_URL = /\/mail\/inbox(\?|$)/;

/**
 * A conversation open in the unified inbox. The thread is a path segment, so
 * "is a thread open" is a question about the address rather than about a param.
 */
export const UNIFIED_INBOX_THREAD_URL = /\/mail\/inbox\/[^/?#]+/;

/** The same, for a conversation open in the flagged list. */
export const FLAGGED_THREAD_URL = /\/mail\/flagged\/[^/?#]+/;

/** The flagged list, with nothing open under it. */
export const FLAGGED_URL = /\/mail\/flagged(\?|$)/;

/**
 * The compose surface, over whichever list it was opened from, with or without
 * the draft it is writing to. It is a segment too: what the pane shows is what
 * the address names, and what it is editing is the segment under that.
 */
export const COMPOSE_URL = /\/mail\/[^/?#]+\/compose(\/[^/?#]+)?(\?|$)/;

/**
 * A reply, reply-all or forward: a segment under the message it answers, with
 * or without the draft it is writing to. The source is the segment above it, so
 * an address that names a reply names what it answers as well.
 */
export const REPLY_URL =
	/\/mail\/[^/?#]+\/[^/?#]+\/[^/?#]+\/(reply|reply-all|forward)(\/[^/?#]+)?(\?|#|$)/;

/** The same reply, once the first autosave has given it a draft to write to. */
export const REPLY_DRAFT_URL = /\/(reply|reply-all|forward)\/[^/?#]+(\?|#|$)/;

/** The outbox with a message open. Also a segment, for the same reason. */
export const OUTBOX_MESSAGE_URL = /\/mail\/outbox\/draft\/[^/?#]+/;

/** The outbox list, with nothing open under it. */
export const OUTBOX_URL = /\/mail\/outbox(\?|$)/;

/** A conversation open in a folder: the folder, then the thread under it. */
export const MAILBOX_THREAD_URL =
	/\/mail\/(?!(?:inbox|flagged|outbox)(?:[/?#]|$))[^/?#]+\/[^/?#]+/;

/**
 * A folder's rows, which are the only rows in the app rendered as real anchors.
 * They used to be found by the selection param in their href; the selection is
 * the address now, so the row is found by what it is.
 */
export const MAILBOX_ROW_LINK = "a[data-message-row]";
