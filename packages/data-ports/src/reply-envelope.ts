/**
 * Whom an answer goes to, what it is called and which thread it joins, read off
 * the message it answers.
 */
import { ReferenceType } from "@remit/domain-enums";

export const replySubject = (subject?: string): string => {
	if (!subject) return "Re: ";
	return /^re:\s/i.test(subject) ? subject : `Re: ${subject}`;
};

export const forwardSubject = (subject?: string): string => {
	if (!subject) return "Fwd: ";
	return /^fwd?:\s/i.test(subject) ? subject : `Fwd: ${subject}`;
};

export interface ReplyAddress {
	normalizedEmail: string;
}

export interface AnsweredEnvelope<T extends ReplyAddress> {
	from: readonly T[];
	replyTo: readonly T[];
	to: readonly T[];
	cc: readonly T[];
}

/** The people who wrote the message, at the address they want answers on. */
export const replyRecipients = <T extends ReplyAddress>(
	envelope: AnsweredEnvelope<T>,
): T[] => [...(envelope.replyTo.length > 0 ? envelope.replyTo : envelope.from)];

/**
 * Everybody else the message was addressed to, for the Cc of a reply to all.
 * `ownEmail` is the address the message reached, so a person is never copied in
 * on their own answer.
 */
export const replyAllCopies = <T extends ReplyAddress>(
	envelope: AnsweredEnvelope<T>,
	ownEmail?: string,
): T[] => {
	const listed = new Set(
		replyRecipients(envelope).map((a) => a.normalizedEmail.toLowerCase()),
	);
	if (ownEmail) listed.add(ownEmail.toLowerCase());
	return [...envelope.to, ...envelope.cc].filter((address) => {
		const email = address.normalizedEmail.toLowerCase();
		if (listed.has(email)) return false;
		listed.add(email);
		return true;
	});
};

export interface MessageReference {
	messageIdValue: string;
	referenceType: string;
	referenceOrder: number;
}

/** The headers that file a reply in the thread of the message it answers. */
export const replyThread = (
	messageIdValue: string | undefined,
	messageReferences: readonly MessageReference[],
): { inReplyTo?: string; references: string[] } => {
	const ofType = (type: string): string[] =>
		messageReferences
			.filter((reference) => reference.referenceType === type)
			.sort((a, b) => a.referenceOrder - b.referenceOrder)
			.map((reference) => reference.messageIdValue);
	const inherited = ofType(ReferenceType.References);
	const references =
		inherited.length > 0 ? inherited : ofType(ReferenceType.InReplyTo);
	if (messageIdValue && !references.includes(messageIdValue)) {
		references.push(messageIdValue);
	}
	return { inReplyTo: messageIdValue, references };
};
