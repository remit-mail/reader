/**
 * Build the public CloudFront URL that fetches a single body part for a
 * message. The path layout is what the Lambda@Edge JWT verifier expects
 * (PR 1 of #224): `/content/accounts/{accountConfigId}/{accountId}/messages/
 * {messageId}/parts/{partPath}`.
 *
 * The function is intentionally pure — domain comes from configuration so
 * tests can pin the output without env vars. `partPath` is passed through
 * `encodeURIComponent` because IMAP section paths are dot-separated digits
 * (e.g. `1`, `1.2`, `2.1.3`) but a defensive encode keeps the builder safe
 * if the path ever carries unexpected characters.
 */
import {
	buildBodyPartKey,
	buildStorageContentUrl,
	type ContentSigner,
} from "@remit/storage-service";

export interface BuildContentUrlInput {
	domain: string;
	accountConfigId: string;
	accountId: string;
	messageId: string;
	partPath: string;
	/**
	 * When present (self-host stack), append an `exp`/`sig` signature scoped to
	 * this account's storage path. Absent on AWS, where Lambda@Edge guards the
	 * URL and the path stays unsigned. See `getContentSigner`.
	 */
	sign?: ContentSigner;
}

export const buildContentUrl = (input: BuildContentUrlInput): string => {
	const { domain, accountConfigId, accountId, messageId, partPath, sign } =
		input;
	return buildStorageContentUrl({
		domain,
		storageKey: buildBodyPartKey(
			accountConfigId,
			accountId,
			messageId,
			partPath,
		),
		sign,
	});
};
