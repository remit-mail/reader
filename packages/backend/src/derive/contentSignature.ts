import {
	type ContentSigner,
	createContentSigner,
} from "@remit/storage-service";
import type { ApiConfig } from "../config/api-config.js";

/**
 * Build the content-URL signer for the current environment, or `undefined` when
 * signing does not apply. Signing is enforced on the self-host SQL backend,
 * which serves `/content/*` straight from the backend container; on AWS the
 * Lambda@Edge JWT verifier guards `/content/*` and the URL stays unsigned so
 * CloudFront/S3 behaviour is unchanged.
 */
export const getContentSigner = (
	config: ApiConfig,
): ContentSigner | undefined =>
	config.auth.mode === "BetterAuthJwt"
		? createContentSigner(config.auth.contentSigningSecret)
		: undefined;
