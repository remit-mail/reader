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
import { isNotFoundError } from "@remit/data-ports/errors";
import {
	AuthResultVerdict,
	ClassificationFailureKind,
	MessageKeywordFlag,
	RescanFailureCode,
	SenderOverride,
	SpamKind,
	SpamModelOutcome,
} from "@remit/domain-enums";
import { foldersSpamCheckKeepsOutOf } from "@remit/mail-oauth-service";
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
import type { PlaceMessageDeps } from "../place-message.js";
import { isPlacementUnsettled } from "../placement-settled.js";
import { readMailSenderPlacement } from "../sender-placement.js";
import {
	decideSpamVerdict,
	type SpamConfig,
	spamClearsJunk,
	spamPlacementOf,
} from "./index.js";
import { removeSpamLabels } from "./spam-labels.js";

type Kind = (typeof SpamKind)[keyof typeof SpamKind];

type FailureCode = (typeof RescanFailureCode)[keyof typeof RescanFailureCode];

export const RESCAN_LIMIT = 10;

export interface RescanDeps {
	message: Pick<IMessageRepository, "get" | "placesOf" | "update">;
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
	imapHost: string;
}

export interface RescanInput {
	messageIds: string[];
	move: boolean;
}

interface RescanCall {
	move: boolean;
	gate: ClassifierGate;
	ownAddresses: string[];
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

const wasKeptFromJunk = (
	message: Pick<MessageItem, "placementVerdict">,
): boolean => message.placementVerdict?.dryRun === true;

/**
 * The labels a rescan takes off. Mail that was kept out of Junk loses its label
 * only when the rescan cleared it or gave it another one, and the last stored
 * verdict doesn't say which kind that label is.
 */
const staleSpamLabels = (
	message: Pick<MessageItem, "spamVerdict" | "placementVerdict">,
	settings: Parameters<typeof spamPlacementOf>[1],
	labels: readonly string[],
	isClean: boolean,
): Kind[] => {
	const kinds = Object.values(SpamKind);
	if (wasKeptFromJunk(message)) {
		return isClean || kinds.some((kind) => labels.includes(kind)) ? kinds : [];
	}
	const previous = spamPlacementOf(message.spamVerdict, settings);
	return previous.action === "None" ? [] : [previous.label];
};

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
		const gate = await readClassifierGate(this.deps.classifier, account);
		const ownAddresses = (
			await this.deps.spam.accountService.listAllByAccountConfig(
				account.accountConfigId,
			)
		).map((owned) => owned.email);
		const call: RescanCall = { move: input.move, gate, ownAddresses };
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
		const { move, gate, ownAddresses } = call;
		const message = await deps.message
			.get(messageId)
			.catch((error: unknown) => {
				if (isNotFoundError(error)) return undefined;
				throw error;
			});
		const [place] = await deps.message.placesOf([messageId]);
		if (!message || !place) {
			return failed(messageId, RescanFailureCode.NotFound);
		}
		const { listedIn } = place;
		const [mailbox] = await deps.mailbox.get(account.accountId, [listedIn]);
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
		const parsed = await parseMessageBody(raw, Number.POSITIVE_INFINITY);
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
				deps.spam.providers,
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
		const clearedAs = spamClearsJunk(
			verdict,
			deps.spam.spamPipeline,
			authentication.dmarc,
		);
		const { update, labels, junk, moved } = await recordArrival(deps.spam, {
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
							listedIn,
							parsed,
							contentHash: contentHashOf(raw),
							roles: await resolveFolderRoleMailboxes(
								deps.placement.mailboxSpecialUseService,
								account.accountId,
							),
							sender,
							move: true,
							textIsLate: false,
							junkExit: {
								state: "Rescue",
								cleared: clearedAs,
							},
							spamCheckKeepsOutOf: () =>
								foldersSpamCheckKeepsOutOf(
									deps.spam.providers,
									account.imapHost,
								),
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
		// Without an answer, or when the spam check failed, mail that was kept out of
		// Junk stays junk.
		const isClean =
			cleared ||
			(!junk &&
				verdict.state !== "Failed" &&
				(consulted.state === "Answered" || clearedAs !== undefined));
		await this.dropStaleSpamLabel(
			accountConfigId,
			message,
			staleSpamLabels(message, settings, labels, isClean),
			labels,
		);
		await deps.message.update(messageId, {
			...(isClean && wasKeptFromJunk(message)
				? { placementVerdict: null }
				: {}),
			...update,
		});
		return {
			ok: true,
			success: {
				messageId,
				verdict,
				labels,
				moved,
			},
		};
	}

	/**
	 * A rescan replaces the verdict, so the label the previous verdict placed
	 * goes with it unless the new verdict carries it too. A reported or
	 * Junk-flagged message keeps its label: the owner put it there.
	 */
	private async dropStaleSpamLabel(
		accountConfigId: string,
		message: Pick<MessageItem, "messageId" | "spamReport">,
		stale: readonly Kind[],
		kept: readonly string[],
	): Promise<void> {
		const { messageFlag, messageLabel, spam } = this.deps;
		if (message.spamReport || stale.length === 0) return;
		if (await messageFlag.hasFlag(message.messageId, MessageKeywordFlag.Junk)) {
			return;
		}
		await removeSpamLabels(
			{ label: spam.labelService, messageLabel },
			accountConfigId,
			message.messageId,
			stale,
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
