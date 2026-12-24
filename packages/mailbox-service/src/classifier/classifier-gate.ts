import type {
	IAccountConfigRepository,
	IAccountRepository,
	IAccountSettingRepository,
	IMessageLabelRepository,
} from "@remit/data-ports";
import { signInProviderOf } from "@remit/data-ports/account-sign-in";
import {
	CLASSIFICATION_PRESETS,
	type ClassificationDeploymentDefault,
} from "@remit/data-ports/classification-presets";
import {
	type ResolvedClassificationApiKey,
	readResolvedClassification,
} from "@remit/data-ports/classification-resolver";
import { OutsideClassification } from "@remit/domain-enums";
import { type ProviderList, providerByKey } from "@remit/mail-oauth-service";
import {
	deserializeEncryptedPayload,
	type SecretsService,
} from "@remit/secrets-service";
import type { ParsedMail } from "mailparser";
import {
	type ClassificationLabelDeps,
	type ClassificationLabels,
	ensureClassificationLabels,
} from "../classification-labels.js";
import type {
	ClassifierLogger,
	ClassifierProvider,
} from "./classifier-adapter.js";
import type {
	ClassifierAuthentication,
	ClassifierMessage,
} from "./classifier-request.js";
import {
	outsideClassificationName,
	outsideClassificationOf,
} from "./outside-classification.js";

export interface ClassifierConfig {
	account: Pick<IAccountRepository, "get">;
	providers: ProviderList;
	accountSetting: Pick<
		IAccountSettingRepository,
		"getMany" | "claimDailyCount"
	>;
	accountConfig: Pick<IAccountConfigRepository, "get">;
	getClassificationDefault: () => Promise<ClassificationDeploymentDefault>;
	secrets: Pick<SecretsService, "decrypt">;
	labelService: ClassificationLabelDeps;
	messageLabelService: Pick<IMessageLabelRepository, "apply">;
	logger: ClassifierLogger;
}

export type ClassifierGate =
	| { state: "Off" }
	| {
			state: "On";
			provider: ClassifierProvider;
			classifiesAfter: number;
			dailyLimit: number;
			labels: ClassificationLabels;
	  };

export const CLASSIFIER_OFF: ClassifierGate = { state: "Off" };

type KeyRead = { ok: true; apiKey: string } | { ok: false };

const readKey = (
	config: ClassifierConfig,
	apiKey: ResolvedClassificationApiKey,
): Promise<KeyRead> => {
	if (apiKey.source === "Default") {
		return Promise.resolve({ ok: true, apiKey: "" });
	}
	if (apiKey.source === "Deployment") {
		return Promise.resolve({ ok: true, apiKey: apiKey.apiKey });
	}
	const ciphertext = deserializeEncryptedPayload(apiKey.ciphertext);
	return config.secrets.decrypt(ciphertext).then(
		(apiKey): KeyRead => ({ ok: true, apiKey }),
		(): KeyRead => ({ ok: false }),
	);
};

const mayUseService = async (
	config: ClassifierConfig,
	accountId: string,
	baseUrl: string,
): Promise<boolean> => {
	const account = await config.account.get(accountId);
	const key = signInProviderOf(account);
	if (!key) return true;
	const { provider } = await providerByKey(config.providers, key);
	const answer = outsideClassificationOf(
		account,
		provider,
		await config.accountSetting.getMany(
			[account.accountConfigId],
			[outsideClassificationName(accountId)],
		),
		baseUrl,
	);
	return (
		answer === OutsideClassification.NotNeeded ||
		answer === OutsideClassification.Allowed
	);
};

/**
 * Every call to the classification service about somebody's mail needs an open
 * gate: for the category, for the spam model and for a rescan.
 */
export const readClassifierGate = async (
	config: ClassifierConfig,
	{
		accountId,
		accountConfigId,
	}: { accountId: string; accountConfigId: string },
): Promise<ClassifierGate> => {
	const resolved = await readResolvedClassification(config, accountConfigId);
	if (resolved.state === "UnknownPreset") {
		config.logger.warn(
			{ accountConfigId, presetId: resolved.presetId },
			"Stored classification preset is unknown; using the built-in rules",
		);
		return CLASSIFIER_OFF;
	}
	if (resolved.state === "Unrunnable") {
		config.logger.warn(
			{ accountConfigId, presetId: resolved.presetId, reason: resolved.reason },
			"Classification provider cannot run; using the built-in rules",
		);
		return CLASSIFIER_OFF;
	}
	if (resolved.state === "NotConfigured" || !resolved.enabled.value) {
		return CLASSIFIER_OFF;
	}
	if (!(await mayUseService(config, accountId, resolved.baseUrl.value))) {
		return CLASSIFIER_OFF;
	}
	const presetId = resolved.presetId.value;
	const key = await readKey(config, resolved.apiKey);
	if (!key.ok) {
		config.logger.warn(
			{ accountConfigId, presetId },
			"Classification api key does not decrypt; using the built-in rules",
		);
		return CLASSIFIER_OFF;
	}
	return {
		state: "On",
		provider: {
			adapterShape: CLASSIFICATION_PRESETS[presetId].adapterShape,
			baseUrl: resolved.baseUrl.value,
			model: resolved.model.value,
			apiKey: key.apiKey,
		},
		classifiesAfter: resolved.classifiesAfter,
		dailyLimit: resolved.dailyLimit.value,
		labels: await ensureClassificationLabels(
			config.labelService,
			accountConfigId,
		),
	};
};

export const isProviderSpamHeader = (name: string): boolean => {
	const lower = name.toLowerCase();
	return (
		lower.startsWith("x-spam-") ||
		lower === "x-spamexperts-class" ||
		lower === "x-halone-spam-probability"
	);
};

// The provider's spam verdict is not a signal (issue #1553), so the
// classifier never sees it either.
export const classifierMessageOf = (
	parsed: ParsedMail,
	authentication: ClassifierAuthentication,
): ClassifierMessage => ({
	headers: parsed.headerLines
		.map(({ line }) => {
			const colon = line.indexOf(":");
			return {
				name: line.slice(0, colon),
				value: line.slice(colon + 1).trim(),
			};
		})
		.filter((header) => !isProviderSpamHeader(header.name)),
	authentication,
	text: parsed.text ?? "",
});
