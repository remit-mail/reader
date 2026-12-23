import {
	type SignedPathFailure,
	signStoragePath,
	verifyStoragePath,
} from "./signed-path.js";

/**
 * Signed-URL scheme for `/content/*` on the self-host stack.
 *
 * On AWS the same bytes are guarded by CloudFront + a Lambda@Edge JWT verifier.
 * The self-host stack serves `/content/*` straight from the backend container,
 * and a bearer token cannot ride along on an `<img src>` / `<a href>` content
 * load rendered inside email HTML. So the backend signs each content URL when
 * it hands the SPA a `BodyPartResponse.contentUrl`, and the `/content` route
 * verifies the signature instead of a bearer.
 *
 * The signature covers the account-scoped storage path (`accounts/{cfg}/{acc}/
 * messages/{msg}/parts/{part}`) plus an expiry. Because the path — including
 * both account ids — is part of the signed message, a signature minted for
 * account A's content cannot be replayed against account B's path (the
 * recomputed HMAC won't match). The backend only ever mints signatures for the
 * authenticated caller's own accountConfigId, so a caller can never obtain a
 * valid signature for another account. This is the presigned-URL capability
 * model the export flow already uses: possession of the URL grants access until
 * it expires, bounded by a short TTL.
 *
 * The HMAC itself lives in `signed-path.ts`, shared with the write side (an
 * attachment upload URL) under a different derivation label. This module is the
 * read side: its label, its TTL, and the one place a `/content` link is built,
 * for attachments and export archives alike.
 */

const KEY_DERIVATION_LABEL = "remit-content-url-signing-v1";

/**
 * Default validity window for a signed content URL. Long enough to cover a
 * viewing session (react-query caches describeMessage for 30 min and inline
 * images may load late), short enough to bound the replay window if a URL
 * leaks.
 */
export const CONTENT_URL_TTL_SECONDS = 3600;

export interface ContentSignature {
	exp: number;
	sig: string;
}

/**
 * A function that signs a decoded, account-scoped storage path and returns the
 * `exp`/`sig` query params to append to its content URL.
 */
export type ContentSigner = (relativePath: string) => ContentSignature;

export const createContentSigner = (
	masterSecret: string,
	ttlSeconds: number = CONTENT_URL_TTL_SECONDS,
): ContentSigner => {
	return (relativePath) => {
		const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
		return {
			exp,
			sig: signStoragePath(masterSecret, KEY_DERIVATION_LABEL, relativePath, [
				exp,
			]),
		};
	};
};

export type ContentSignatureFailure = SignedPathFailure;

export type ContentSignatureResult =
	| { valid: true }
	| { valid: false; reason: ContentSignatureFailure };

/**
 * Verify a signed content request. Recomputes the HMAC over the requested path
 * and the supplied expiry and constant-time compares it against the presented
 * signature. Pure so the decision can be unit-tested without a live server.
 */
export const verifyContentSignature = (
	relativePath: string,
	expRaw: string | undefined,
	sig: string | undefined,
	masterSecret: string,
	nowSeconds: number,
): ContentSignatureResult => {
	if (!expRaw || !sig) return { valid: false, reason: "missing" };

	const exp = Number(expRaw);
	if (!Number.isInteger(exp) || exp <= 0) {
		return { valid: false, reason: "malformed" };
	}

	return verifyStoragePath(
		masterSecret,
		KEY_DERIVATION_LABEL,
		relativePath,
		[exp],
		sig,
		nowSeconds,
	);
};

export interface BuildStorageContentUrlInput {
	domain: string;
	storageKey: string;
	/** Absent where the edge guards `/content` itself; the link is then unsigned. */
	sign?: ContentSigner;
}

export const buildStorageContentUrl = (
	input: BuildStorageContentUrlInput,
): string => {
	const { domain, storageKey, sign } = input;
	const normalizedDomain = domain.replace(/\/+$/, "");
	const base = normalizedDomain.startsWith("http")
		? normalizedDomain
		: `https://${normalizedDomain}`;
	// The signed message is the decoded, account-scoped storage path — the same
	// value the `/content` route recomputes from `req.path`. Keep it in lockstep
	// with the verifier's `req.path.replace(/^\/content\//, "")`.
	const safeKey = storageKey
		.split("/")
		.map((segment) => encodeURIComponent(segment))
		.join("/");
	const url = `${base}/content/${safeKey}`;
	if (!sign) return url;
	const { exp, sig } = sign(storageKey);
	return `${url}?exp=${exp}&sig=${encodeURIComponent(sig)}`;
};
