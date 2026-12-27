import type {
	ClassifierScoreItem,
	MessageItem,
	MessageSpamVerdict,
	UpdateMessageInput,
} from "@remit/data-ports";
import { MessageClassificationState } from "@remit/domain-enums";
import type { ParsedMail } from "mailparser";
import { ensureLabel } from "./classification-labels.js";
import type {
	ClassifierConfig,
	ClassifierGate,
} from "./classifier/classifier-gate.js";
import {
	type ClassifierVerdict,
	classificationLabelOf,
} from "./classifier/classifier-precedence.js";
import {
	extractPrimaryFromEmail,
	type ParsedMessageClassification,
} from "./classify-message.js";
import type { FilterDecision } from "./filters/pipeline.js";
import { type FolderRoleMailboxes, placementOf } from "./folder-placement.js";
import type { AuthenticationEvidence } from "./heuristics/classifyByHeaders.js";
import type { JunkExit } from "./heuristics/classifyPlacement.js";
import {
	hasDecidedCategory,
	type MessageCategoryValue,
} from "./message-category.js";
import {
	type PlaceMessageDeps,
	type PlaceMessageInput,
	type PlaceMessageResult,
	placeMessage,
} from "./place-message.js";
import type { SenderPlacement } from "./sender-placement.js";
import {
	classifierMayJunk,
	type SpamArrival,
	type SpamConfig,
	type SpamPlacement,
	spamKindOf,
	spamModelAccessOf,
} from "./spam/index.js";

type Account = { accountId: string; accountConfigId: string };
type Classification = ParsedMessageClassification["fields"];

/** The spam check's input for one message, as body sync and rescan send it. */
export const spamArrivalOf = (input: {
	account: Account;
	parsed: ParsedMail;
	raw: SpamArrival["raw"];
	internalDate: number;
	sender: SenderPlacement;
	filterDecision: FilterDecision;
	classifierScores: ClassifierScoreItem[];
	classification: Classification;
	authentication: AuthenticationEvidence;
	classifier: ClassifierConfig | undefined;
	gate: ClassifierGate;
	ownAddresses: string[];
}): SpamArrival => ({
	accountConfigId: input.account.accountConfigId,
	fromEmail: extractPrimaryFromEmail(input.parsed),
	rcpt: input.ownAddresses,
	parsed: input.parsed,
	raw: input.raw,
	internalDate: input.internalDate,
	sender: input.sender,
	filterDecision: input.filterDecision,
	classifierScores: input.classifierScores,
	model: spamModelAccessOf(input.classifier, input.gate, input.account),
	hasListUnsubscribe: input.classification.hasListUnsubscribe ?? false,
	hasListId: input.parsed.headers.has("list-id"),
	authentication: input.authentication,
});

export interface ArrivalPlacement {
	deps: PlaceMessageDeps;
	row: MessageItem;
	/** The folder that lists it. */
	listedIn: string;
	parsed: ParsedMail;
	contentHash: string;
	roles: FolderRoleMailboxes;
	sender: SenderPlacement;
	move: boolean;
	textIsLate: boolean;
	junkExit: JunkExit;
	spamCheckKeepsOutOf: PlaceMessageInput["spamCheckKeepsOutOf"];
}

export interface ArrivalRecordInput {
	account: Account;
	messageId: string;
	gate: () => Promise<ClassifierGate>;
	classifierVerdict: ClassifierVerdict;
	classifierScores: ClassifierScoreItem[];
	classification: Classification;
	currentCategory: MessageCategoryValue;
	spamVerdict: MessageSpamVerdict;
	spamPlacement: SpamPlacement;
	placement: ArrivalPlacement | undefined;
}

const place = (
	input: ArrivalRecordInput,
	placement: ArrivalPlacement,
	junk: boolean,
): Promise<PlaceMessageResult> =>
	placeMessage(placement.deps, {
		account: input.account,
		message: placement.row,
		listedIn: placement.listedIn,
		parsed: placement.parsed,
		contentHash: placement.contentHash,
		placement: placementOf(placement.listedIn, placement.roles),
		roles: placement.roles,
		sender: placement.sender,
		junk,
		move: placement.move,
		textIsLate: placement.textIsLate,
		junkExit: placement.junkExit,
		spamCheckKeepsOutOf: placement.spamCheckKeepsOutOf,
		now: Date.now(),
	});

/**
 * What body sync and rescan record once the classifier and the spam service
 * have answered: placement, the classifier's and the spam verdict's labels,
 * and the Message update. `category` is write-once (RFC 034 D3.1): a decided
 * one, or a `flags.category` override, wins over the recomputed one. The
 * label rides on the messageId, which a placement move keeps, so it neither
 * waits for the move to settle nor needs reconciling after it.
 */
export const recordArrival = async (
	spam: Pick<
		SpamConfig,
		"labelService" | "messageLabelService" | "spamPipeline"
	>,
	input: ArrivalRecordInput,
): Promise<{
	update: UpdateMessageInput & { category: MessageCategoryValue };
	labels: string[];
	junk: boolean;
	keptFromJunk: boolean;
	moved: boolean;
}> => {
	const { account, messageId, gate, classifierVerdict } = input;
	const junk =
		(classifierVerdict.kind === "Junk" &&
			classifierMayJunk(input.spamVerdict, spam.spamPipeline)) ||
		input.spamPlacement.action === "Junk";
	const placed: PlaceMessageResult = input.placement
		? await place(input, input.placement, junk)
		: { state: "Skipped" };
	const keptFromJunk = placed.state === "KeptFromJunk";
	const spamLabel =
		input.spamPlacement.action !== "None"
			? input.spamPlacement.label
			: keptFromJunk && spamKindOf(input.spamVerdict);

	const classifierLabel = classificationLabelOf(classifierVerdict);
	const classifierGate = classifierLabel ? await gate() : undefined;
	const labels = [
		...(classifierLabel && classifierGate?.state === "On"
			? [classifierGate.labels[classifierLabel]]
			: []),
		...(spamLabel
			? [
					await ensureLabel(
						spam.labelService,
						account.accountConfigId,
						spamLabel,
					),
				]
			: []),
	];
	for (const label of labels) {
		await spam.messageLabelService.apply({
			messageId,
			labelId: label.labelId,
			accountConfigId: account.accountConfigId,
		});
	}

	return {
		update: {
			...input.classification,
			category: hasDecidedCategory(input.currentCategory)
				? input.currentCategory
				: classifierVerdict.kind === "Category"
					? classifierVerdict.category
					: input.classification.category,
			classificationState: MessageClassificationState.Examined,
			classifierScores: input.classifierScores,
			spamVerdict: input.spamVerdict,
			...(placed.state === "Skipped" ? {} : placed.update),
		},
		labels: labels.map((label) => label.name),
		junk,
		keptFromJunk,
		moved: placed.state === "Moved",
	};
};
