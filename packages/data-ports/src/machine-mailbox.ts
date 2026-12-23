/**
 * Mailbox names that mean "no person reads this", in lower case with every
 * separator written as `-`. The classifier files mail from them as `automated`
 * and the address search leaves them out, both on whole words of the local
 * part, so `jobalerts-noreply` matches and `bruno.reply` does not.
 *
 * Deliberately excludes ambiguous, human-reachable names (`support`, `info`,
 * `contact`, `hello`, `sales`): a person does answer those, and a wrong entry
 * here silently buries real mail in `automated`.
 */
export const MACHINE_MAILBOX_NAMES: readonly string[] = [
	"noreply",
	"no-reply",
	"donotreply",
	"donot-reply",
	"do-not-reply",
	"notification",
	"notifications",
	"notify",
	"automailer",
	"auto-mailer",
	"automated",
	"autoreply",
	"auto-reply",
	"mailerdaemon",
	"mailer-daemon",
	"postmaster",
	"bounce",
	"bounces",
	"alert",
	"alerts",
];
