import type { IAccountRepository } from "@remit/data-ports";
import type { SecretsService } from "@remit/secrets-service";
import type { TokenService } from "./context.js";
import type { OAuthLifecycleDeps } from "./with-oauth-lifecycle.js";

export const buildLifecycleDeps = (
	secrets: SecretsService,
	accounts: IAccountRepository,
	tokenService: TokenService,
): OAuthLifecycleDeps => ({ secrets, accounts, tokenService });
