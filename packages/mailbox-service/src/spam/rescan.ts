import type {
	IAddressRepository,
	IMailboxRepository,
	IMessageFlagRepository,
	IMessageLabelRepository,
	IMessageRepository,
	IThreadMessageRepository,
	MessageItem,
	MessageSpamVerdict,
	RescanFailureItem,
	RescanResultItem,
	RescanSuccessItem,
} from "@remit/data-ports";
import { readResolvedSpamSettings } from "@remit/data-ports";
import { isNotFoundError, NotFoundError } from "@remit/data-ports/errors";
import {
	AuthResultVerdict,
	ClassificationFailureKind,
	MessageKeywordFlag,
	RescanFailureCode,
	SenderOverride,
	SpamModelOutcome,
} from "@remit/domain-enums";
import { foldersEmptiedAt } from "@remit/mail-oauth-service";
import { computeChecksum, type StorageService } from "@remit/storage-service";
import { recordArrival, spamArrivalOf } from "../arrival-decision.js";
import { parseMessageBody } from "../body-parse.js";
import {
	type ClassifierConsultation,
	consultClassifier,
} from "../classifier/classifier-consult.js";
import {
	type ClassifierConfig,
	type ClassifierGate,
	readClassifierGate,
} from "../classifier/classifier-gate.js";
import { classifyParsedMessage } from "../classify-message.js";
import { contentHashOf } from "../content-hash.js";
import type { FilterDecision } from "../filters/pipeline.js";
import { resolveFolderRoleMailboxes } from "../folder-placement.js";
import {
	denormalizeMessageCategory,
	type MessageCategoryDenormalizeDeps,
} from "../message-category.js";
import type { PlaceMessageDeps, PlaceMessageInput } from "../place-message.js";
import { isPlacementUnsettled } from "../placement-settled.js";
import { readMailSenderPlacement } from "../sender-placement.js";
import {
	decideSpamVerdict,
	type SpamConfig,
	spamClearsJunk,
	spamKindOf,
	spamPlacementOf,
} from "./index.js";
import { removeSpamLabels } from "./spam-labels.js";

type FailureCode = (typeof RescanFailureCode)[keyof typeof RescanFailureCode];

export const RESCAN_LIMIT = 10;

export interface RescanDeps {
	message: Pick<IMessageRepository, "get" | "update">;
	messageFlag: Pick<IMessageFlagRepository, "hasFlag">;
	messageLabel: Pick<
		IMessageLabelRepository,
		"apply" | "listByMessageId" | "remove"
	>;
	mailbox: Pick<IMailboxRepository, "get">;
	address: Pick<IAddressRepository, "getAddress" | "countInboundForDomain">;
	threadMessage: MessageCategoryDenormalizeDeps["threadMessageService"] &
		Pick<IThreadMessageRepository, "findByMessageId">;
	storage: Pick<StorageService, "retrieve">;
	spam: SpamConfig;
	classifier: ClassifierConfig;
	placement: PlaceMessageDeps & {
		mailboxSpecialUseService: Parameters<typeof resolveFolderRoleMailboxes>[0];
	};
}

export interface RescanAccount {
	accountId: string;
	accountConfigId: string;
}

export interface RescanInput {
	messageIds: string[];
	move: boolean;
}

interface RescanCall {
	move: boolean;
	gate: ClassifierGate;
	ownAddresses: string[];
	emptiedByServer: PlaceMessageInput["emptiedByServer"];
}

type Outcome =
	| { ok: true; success: RescanSuccessItem }
	| { ok: false; failure: RescanFailureItem };

const RETRYABLE: ReadonlySet<FailureCode> = new Set([
	RescanFailureCode.RateLimited,
	RescanFailureCode.DailyCap,
	RescanFailureCode.NotSettled,
]);

const failed = (messageId: string, code: FailureCode): Outcome => ({
	ok: false,
	failure: { messageId, code, retryable: RETRYABLE.has(code) },
});

const classifierFailure = (
	consulted: ClassifierConsultation,
): FailureCode | undefined => {
	if (consulted.state === "AtLimit") return RescanFailureCode.DailyCap;
	if (consulted.state !== "NoAnswer") return undefined;
	if (consulted.kind === ClassificationFailureKind.RateLimited) {
		return RescanFailureCode.RateLimited;
	}
	throw new Error(
		`The category classifier failed (${consulted.kind}); check the classification provider in settings.`,
	);
};

const MODEL_FAILURE: Partial<
	Record<
		Extract<MessageSpamVerdict, { state: "Checked" }>["modelOutcome"],
		FailureCode
	>
> = {
	[SpamModelOutcome.DailyLimit]: RescanFailureCode.DailyCap,
	[SpamModelOutcome.RateLimited]: RescanFailureCode.RateLimited,
};

const spamFailure = (verdict: MessageSpamVerdict): FailureCode | undefined =>
	verdict.state === "Checked" ? MODEL_FAILURE[verdict.modelOutcome] : undefined;

/**
 * Checks up to {@link RESCAN_LIMIT} messages again with the category
 * classifier and the spam service (RFC 041), in parallel, and answers per
 * message as SQS `SendMessageBatch` does. Category stays write-once (RFC 034):
 * only `uncategorized` mail gets one. A message the owner cleared (Not spam,
 * or a Never in Spam sender) gets its verdict recorded and no spam label; one
 * marked Not spam never moves. With `move`, a message in Junk returns to the
 * Inbox when the spam check clears it.
 */
export class RescanService {
	constructor(private readonly deps: RescanDeps) {}

	async rescan(
		account: RescanAccount,
		input: RescanInput,
	): Promise<RescanResultItem> {
		const gate = await readClassifierGate(
			this.deps.classifier,
			account.accountConfigId,
		);
		const owned = await this.deps.spam.accountService.listAllByAccountConfig(
			account.accountConfigId,
		);
		const mailAccount = owned.find(
			({ accountId }) => accountId === account.accountId,
		);
		if (!mailAccount) {
			throw new NotFoundError(`Account ${account.accountId} not found`);
		}
		const call: RescanCall = {
			move: input.move,
			gate,
			ownAddresses: owned.map(({ email }) => email),
			emptiedByServer: () =>
				foldersEmptiedAt(this.deps.spam.providers, mailAccount.imapHost),
		};
		const outcomes = await Promise.all(
			[...new Set(input.messageIds)].map((messageId) =>
				this.rescanOne(account, call, messageId),
			),
		);
		return {
			successful: outcomes.flatMap((outcome) =>
				outcome.ok ? [outcome.success] : [],
			),
			failed: outcomes.flatMap((outcome) =>
				outcome.ok ? [] : [outcome.failure],
			),
		};
	}

	private async rescanOne(
		account: RescanAccount,
		call: RescanCall,
		messageId: string,
	): Promise<Outcome> {
		const { deps } = this;
		const { move, gate, ownAddresses, emptiedByServer } = call;
		const message = await deps.message
			.get(messageId)
			.catch((error: unknown) => {
				if (isNotFoundError(error)) return undefined;
				throw error;
			});
		if (!message) return failed(messageId, RescanFailureCode.NotFound);
		const [mailbox] = await deps.mailbox.get(account.accountId, [
			message.mailboxId,
		]);
		if (mailbox?.accountId !== account.accountId) {
			return failed(messageId, RescanFailureCode.NotPermitted);
		}
		if (move && isPlacementUnsettled(message)) {
			return failed(messageId, RescanFailureCode.NotSettled);
		}
		if (!message.bodyStorageKey) {
			return failed(messageId, RescanFailureCode.NotFound);
		}
		const raw = await deps.storage.retrieve(message.bodyStorageKey);
		const parsed = await parseMessageBody(raw);
		const { accountConfigId } = account;
		const sender = await readMailSenderPlacement(
			deps.address,
			deps.threadMessage,
			accountConfigId,
			messageId,
			parsed,
		);

		// A body can be fetched again between any two steps here. The row then
		// names the origin of other bytes, which says nothing about these.
		const stored = message.authResult?.bodyOrigin;
		const { fields: classification, authentication } =
			await classifyParsedMessage(
				deps.address,
				accountConfigId,
				parsed,
				stored?.checksumSha256 === computeChecksum(raw) ? stored : undefined,
			);
		const consulted = await consultClassifier(
			deps.classifier,
			gate,
			account,
			parsed,
			authentication,
			sender.senderOverride,
			Date.now(),
		);
		const classifierCode = classifierFailure(consulted);
		if (classifierCode) return failed(messageId, classifierCode);

		const classifierScores =
			consulted.state === "Answered"
				? consulted.scores
				: message.classifierScores;
		const verdict = await decideSpamVerdict(
			deps.spam,
			deps.address,
			spamArrivalOf({
				account,
				parsed,
				raw: async () => Buffer.from(raw),
				internalDate: message.internalDate,
				sender,
				filterDecision: await this.filterDecisionOf(message),
				classifierScores:
					consulted.state === "Answered" ? consulted.scores : [],
				classification,
				authentication,
				classifier: deps.classifier,
				gate,
				ownAddresses,
			}),
		);
		const spamCode = spamFailure(verdict);
		if (spamCode) return failed(messageId, spamCode);

		const settings = await readResolvedSpamSettings(deps.spam, accountConfigId);
		const markedNotSpam =
			message.spamCleared ||
			(await deps.messageFlag.hasFlag(messageId, MessageKeywordFlag.NotJunk));
		const cleared =
			(sender.senderOverride === SenderOverride.NeverSpam &&
				authentication.dmarc !== AuthResultVerdict.Fail) ||
			markedNotSpam;
		const { update, labels } = await recordArrival(deps.spam, {
			account,
			messageId,
			gate: async () => gate,
			classifierVerdict:
				consulted.state === "Answered" ? consulted.verdict : { kind: "None" },
			classifierScores,
			classification,
			currentCategory: message.category,
			spamVerdict: verdict,
			spamPlacement: cleared
				? { action: "None" }
				: spamPlacementOf(verdict, settings),
			placement:
				move && !markedNotSpam
					? {
							deps: deps.placement,
							row: message,
							parsed,
							contentHash: contentHashOf(raw),
							roles: await resolveFolderRoleMailboxes(
								deps.placement.mailboxSpecialUseService,
								account.accountId,
							),
							sender,
							move: true,
							junkExit: {
								state: "Rescue",
								cleared: spamClearsJunk(
									verdict,
									deps.spam.spamPipeline,
									authentication.dmarc,
								),
							},
							emptiedByServer,
						}
					: undefined,
		});
		if (update.category !== message.category) {
			await denormalizeMessageCategory(
				{ threadMessageService: deps.threadMessage },
				accountConfigId,
				messageId,
				{ category: update.category },
			);
		}
		await this.dropStaleSpamLabel(
			accountConfigId,
			message,
			settings,
			labels,
			move,
		);
		await deps.message.update(messageId, update);
		return {
			ok: true,
			success: {
				messageId,
				verdict,
				labels,
				moved: update.movedByRemit === true,
			},
		};
	}

	/**
	 * A rescan replaces the verdict, so the label the previous verdict placed
	 * goes with it unless the new verdict carries it too. A reported or
	 * Junk-flagged message keeps its label: the owner put it there. The label of
	 * mail that was kept out of Junk goes only when placement was decided again.
	 */
	private async dropStaleSpamLabel(
		accountConfigId: string,
		message: Pick<
			MessageItem,
			"messageId" | "spamVerdict" | "spamReport" | "placementVerdict"
		>,
		settings: Parameters<typeof spamPlacementOf>[1],
		kept: readonly string[],
		placedAgain: boolean,
	): Promise<void> {
		const { messageFlag, messageLabel, spam } = this.deps;
		if (message.spamReport) return;
		if (await messageFlag.hasFlag(message.messageId, MessageKeywordFlag.Junk)) {
			return;
		}
		const previous = spamPlacementOf(message.spamVerdict, settings);
		const wasKeptFromJunk = message.placementVerdict?.dryRun === true;
		if (previous.action === "None" && !(placedAgain && wasKeptFromJunk)) return;
		await removeSpamLabels(
			{ label: spam.labelService, messageLabel },
			accountConfigId,
			message.messageId,
			[
				previous.action === "None"
					? spamKindOf(message.spamVerdict)
					: previous.label,
			],
			kept,
		);
	}

	private async filterDecisionOf(
		message: Pick<MessageItem, "messageId" | "filterMove">,
	): Promise<FilterDecision> {
		const applied = await this.deps.messageLabel.listByMessageId(
			message.messageId,
		);
		return {
			labels: applied.flatMap((row) =>
				row.appliedByFilterId
					? [{ labelId: row.labelId, filterId: row.appliedByFilterId }]
					: [],
			),
			...(message.filterMove
				? {
						move: {
							destinationMailboxId: message.filterMove.destinationMailboxId,
							filterId: message.filterMove.filterId,
						},
					}
				: {}),
		};
	}
}
