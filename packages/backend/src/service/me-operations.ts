import type {
	AccountExportRequestResponse,
	CreateExportResponse,
	QuarantineListResponse,
	VipSuggestionsResponse,
} from "@remit/api-openapi-types";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { NotFoundError } from "@remit/data-ports/errors";
import { SYNC_WARNING_SURFACE_ATTEMPTS } from "@remit/data-ports/sync-warning-state";
import { QuarantineFailureCode } from "@remit/domain-enums";
import { logger } from "@remit/logger";
import { CONTENT_URL_TTL_SECONDS } from "@remit/storage-service";
import { toVipSuggestionEntry } from "../handlers/vip-suggestions.js";
import type { RemitClient } from "./data-client.js";

const SURFACED_WARNING_CAP = 200;

export const listVipSuggestionsFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
): Promise<VipSuggestionsResponse> => ({
	suggestions: (
		await client.address.listSuggestedVips({ accountConfigId })
	).map(toVipSuggestionEntry),
});

/** The messages to report. One with too much text for this server is not at fault. */
export const listQuarantineFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
): Promise<QuarantineListResponse> => {
	const [entries, warnings] = await Promise.all([
		client.quarantine.listByAccountConfigId(accountConfigId),
		client.syncWarning.listSurfacedByAccountConfigId(
			accountConfigId,
			SYNC_WARNING_SURFACE_ATTEMPTS,
			SURFACED_WARNING_CAP,
		),
	]);
	return {
		entries: entries.filter(
			({ failureCode }) => failureCode !== QuarantineFailureCode.TooLarge,
		),
		warnings: warnings.items,
		warningsTotal: warnings.total,
	};
};

export const createExportFor = async (
	client: RemitClient<"accountFanout">,
	accountConfigId: string,
	userId: string,
): Promise<CreateExportResponse> => {
	await ensureAccountConfig(client.accountConfig, accountConfigId);
	const accounts = await client.account.listAllByAccountConfig(accountConfigId);
	if (accounts.length === 0) {
		const { accountExportRequestId } = await client.accountExportRequest.create(
			{
				accountConfigId,
				userId,
				state: "Failed",
				errorMessage: "There is no mail account, so there is nothing to copy.",
			},
		);
		return { statusCode: 202, exportId: accountExportRequestId };
	}
	const exportRequest = await client.accountExportRequest.create({
		accountConfigId,
		userId,
		state: "Pending",
	});
	await client.queues.accountFanout.send({
		body: {
			type: "AccountExport",
			accountConfigId,
			accountExportRequestId: exportRequest.accountExportRequestId,
		},
	});
	// biome-ignore lint/plugin/no-logger-info: account export is an audit-grade signal
	logger.info(
		{
			accountConfigId,
			accountExportRequestId: exportRequest.accountExportRequestId,
		},
		"Account export initiated",
	);
	return { statusCode: 202, exportId: exportRequest.accountExportRequestId };
};

export const getExportFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
	exportId: string,
): Promise<AccountExportRequestResponse> => {
	const exportRequest = await client.accountExportRequest.get(exportId);

	if (exportRequest.accountConfigId !== accountConfigId) {
		throw new NotFoundError(`Export not found: ${exportId}`);
	}

	const downloadUrl =
		exportRequest.state === "Ready" && exportRequest.objectKey
			? await client.storage.getPresignedDownloadUrl(
					exportRequest.objectKey,
					CONTENT_URL_TTL_SECONDS,
				)
			: undefined;

	return {
		accountExportRequestId: exportRequest.accountExportRequestId,
		accountConfigId: exportRequest.accountConfigId,
		userId: exportRequest.userId,
		state: exportRequest.state,
		createdAt: exportRequest.createdAt,
		updatedAt: exportRequest.updatedAt,
		objectKey: exportRequest.objectKey,
		downloadUrl,
		missingMailCount: exportRequest.missingMailCount,
		expiresAt: exportRequest.expiresAt,
		// A try that failed leaves its message, also when a later one works.
		errorMessage:
			exportRequest.state === "Failed" ? exportRequest.errorMessage : undefined,
	};
};
