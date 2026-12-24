import {
	GetSecretValueCommand,
	SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import type { SignInClient } from "@remit/mail-oauth-service";
import { z } from "zod";

export type MsOAuthCredentials = Pick<
	SignInClient,
	"clientId" | "clientSecret"
>;

const MsOAuthSecret = z.object({
	clientId: z.string().min(1),
	clientSecret: z.string().min(1),
});

let client: SecretsManagerClient | null = null;

const secretsManager = (): SecretsManagerClient => {
	if (!client) client = new SecretsManagerClient({});
	return client;
};

const parseSecret = (raw: string): unknown => {
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
};

const readSecret = async (secretArn: string): Promise<MsOAuthCredentials> => {
	const result = await secretsManager().send(
		new GetSecretValueCommand({ SecretId: secretArn }),
	);
	const parsed = MsOAuthSecret.safeParse(
		parseSecret(result.SecretString ?? ""),
	);
	if (!parsed.success) {
		throw new Error(
			"The Microsoft OAuth secret named by MSOAUTH_SECRET_ARN does not hold a JSON object with a non-empty clientId and clientSecret",
		);
	}
	return parsed.data;
};

/** Short enough that a rotated secret works without a restart. */
const KEEP_MS = 5 * 60 * 1000;

export const msOAuthCredentialsFromSecret = (
	secretArn: string,
): (() => Promise<MsOAuthCredentials>) => {
	let kept: { credentials: MsOAuthCredentials; until: number } | undefined;
	return async () => {
		if (kept && kept.until > Date.now()) return kept.credentials;
		const credentials = await readSecret(secretArn);
		kept = { credentials, until: Date.now() + KEEP_MS };
		return credentials;
	};
};
