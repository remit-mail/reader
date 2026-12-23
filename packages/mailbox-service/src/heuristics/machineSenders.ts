import { MACHINE_MAILBOX_NAMES } from "@remit/data-ports/machine-mailbox";

/**
 * Signals that a message was sent by a machine that does not read replies.
 *
 * Distinct from the bulk signals (`Precedence`, `List-Unsubscribe`): a platform
 * notification — an npm publish or 2FA mail, a CI result, a password reset —
 * carries none of those. It is a one-to-one message with an aligned DKIM
 * signature, so before issue #45 it reached the `personal` fallback and sat
 * alongside actual human correspondence.
 */

/**
 * Headers only bulk/notification infrastructure sets. `Feedback-ID` is the
 * per-campaign identifier SES, Google and other ESPs attach to programmatic
 * sends; `X-Auto-Response-Suppress` tells the receiving client not to send
 * vacation replies back, which only a machine sender asks for.
 */
const MACHINE_HEADERS = ["feedback-id", "x-auto-response-suppress"];

/**
 * True when whole words of the From local-part name a known machine mailbox.
 *
 * Word-boundary, not substring: platforms qualify the mailbox on either side
 * (`noreply-github`, `messages-noreply`, `jobalerts-noreply`), so a bare prefix
 * test misses half of them — but a substring test reads `bruno.reply` as
 * "bru|noreply" and files a real person as `automated`. The `+tag` suffix is
 * dropped: it labels a subaddress, never the mailbox.
 */
export const isMachineLocalPart = (localPart: string): boolean => {
	const mailbox = localPart.toLowerCase().split("+")[0].replace(/[._]/g, "-");
	return MACHINE_MAILBOX_NAMES.some((name) =>
		`-${mailbox}-`.includes(`-${name}-`),
	);
};

export const hasMachineHeader = (headerKeys: readonly string[]): boolean => {
	for (const key of headerKeys) {
		if (MACHINE_HEADERS.includes(key.toLowerCase())) return true;
	}
	return false;
};
