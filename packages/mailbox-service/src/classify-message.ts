import type {
	IAddressRepository,
	MessageBodyOrigin,
	ThreadMessageItem,
	UpdateMessageInput,
} from "@remit/data-ports";
import type { ProviderList } from "@remit/mail-oauth-service";
import type { ParsedMail } from "mailparser";
import { findSender } from "./find-sender.js";
import {
	type AuthenticationEvidence,
	classifyByHeaders,
	extractAuthenticity,
	extractAuthResult,
	extractHasListUnsubscribe,
	extractProviderSpam,
} from "./heuristics/classifyByHeaders.js";
import { trustedAuthservIds } from "./heuristics/trustedAuthservIds.js";

type ThreadMessageCategory = ThreadMessageItem["category"];

/**
 * The From address the classifier reads, when there is one to read. Shared by
 * every path that classifies or counts a sender (body-sync's classification,
 * inbound counter and placement signals, and the classification backfill) so
 * they all read the same address off the same bytes, and `findSender` finds its
 * row for all of them.
 */
export const extractPrimaryFromEmail = (parsed: ParsedMail): string | null => {
	const from = parsed.from;
	if (!from || !from.value || from.value.length === 0) return null;
	const address = from.value[0]?.address;
	if (!address) return null;
	return address.toLowerCase();
};

export interface ParsedMessageClassification {
	fields: UpdateMessageInput & { category: ThreadMessageCategory };
	/** The one reading of the mail's Authentication-Results, for every later step. */
	authentication: AuthenticationEvidence;
	categoryOverridden: boolean;
}

/**
 * Header classification, with the sender's `Address.flags.category` override
 * (issue #299, RFC 039 Decision 3) substituted for the header-derived
 * category when one is set. Returns the subset of the Message update that
 * carries the derived fields; the caller folds it into a single UpdateItem
 * alongside `bodyStorageKey` (body-sync) or `classificationState` (the
 * classification backfill, issue #1197). The authentication results are always
 * written, so that checking a message again clears what no longer counts.
 * `bodyOrigin` is where these bytes came from, never the account's host of
 * today: that one can be edited after the bytes were stored.
 *
 * The override wins outright rather than blending with the heuristic — RFC
 * 039 Decision 3 treats a direct reclassification as final, the same as
 * `flags.blocked`/`vip` already override placement. Every caller gates on
 * `hasDecidedCategory` before this result reaches a write, so a message that
 * already carries a real category is never re-touched regardless of what
 * this returns.
 */
export const classifyParsedMessage = async (
	addressService: Pick<IAddressRepository, "getAddress">,
	accountConfigId: string,
	parsed: ParsedMail,
	bodyOrigin: MessageBodyOrigin | undefined,
	providers: ProviderList,
): Promise<ParsedMessageClassification> => {
	const headerCategory = classifyByHeaders(parsed);
	const authentication = extractAuthResult(
		parsed,
		bodyOrigin === undefined
			? []
			: await trustedAuthservIds(providers, bodyOrigin.imapHost),
	);
	const providerSpam = extractProviderSpam(parsed);
	const hasListUnsubscribe = extractHasListUnsubscribe(parsed);

	const fromEmail = extractPrimaryFromEmail(parsed);
	const sender = fromEmail
		? await findSender(addressService, accountConfigId, fromEmail)
		: undefined;
	const categoryOverride = sender?.flags?.category?.value;

	return {
		fields: {
			category: categoryOverride ?? headerCategory,
			hasListUnsubscribe,
			authenticity: extractAuthenticity(parsed, authentication),
			authResult: {
				dmarc: authentication.dmarc,
				spf: authentication.spf,
				dkim: authentication.dkim,
				bodyOrigin,
			},
			...(providerSpam !== null ? { providerSpam } : {}),
		},
		authentication,
		categoryOverridden: categoryOverride !== undefined,
	};
};
