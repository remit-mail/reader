const GMAIL_DOMAINS = ["gmail.com", "googlemail.com"];

const mailboxOf = (address: string): string => {
	const [, name, domain = "gmail.com"] =
		address.toLowerCase().match(/^(.*?)(?:@([^@]*))?$/) ?? [];
	return GMAIL_DOMAINS.includes(domain)
		? `${name.replaceAll(".", "")}@gmail.com`
		: address.toLowerCase();
};

/**
 * Whether two addresses are one mailbox at Google. Gmail ignores dots and has two
 * names for its domain, which a login can leave out. At every other domain a dot
 * makes another person:
 * https://support.google.com/mail/answer/7436150
 */
export const sameGoogleMailbox = (a: string, b: string): boolean =>
	mailboxOf(a) === mailboxOf(b);
