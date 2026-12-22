import {
	deriveFilterTtl,
	FILTER_NO_ACTION,
	type FilterClauses,
	type FilterItem,
	type FilterRuleV1Item,
	filterClausesFromRule,
	filterRuleFromClauses,
	filterRuleHasClauses,
	filterRuleLimitRefusal,
	type IAccountRepository,
	type IFilterRepository,
	type ILabelMailboxRepository,
	type ILabelRepository,
	type IMailboxRepository,
	type MailboxItem,
	narrowFromDomainRule,
	type OrganizeJobRequestItem,
	type UpdateFilterInput,
} from "@remit/data-ports";
import { NotFoundError } from "@remit/data-ports/errors";
import {
	FilterDisabledReason,
	FilterScope,
	FilterState,
} from "@remit/domain-enums";
import {
	type OrganizeJobDeps,
	type OrganizeJobOwner,
	queueOrganizeJob,
} from "./organize-job.js";
import { folderInAccount, ownedAccount, settledFolder } from "./ownership.js";
import { accept, invalid, type Refusable } from "./refusal.js";

export type NewFilter = Pick<
	FilterItem,
	"name" | "scope" | "expiresAt" | "actionLabelId" | "actionMailboxId"
> &
	Partial<Pick<FilterItem, "priority" | "stop">> &
	Pick<FilterClauses, "matchOperator"> & {
		literalClauses?: FilterClauses["literalClauses"];
		rule?: FilterRuleV1Item;
	};

export type FilterPatch = Pick<
	UpdateFilterInput,
	| "name"
	| "scope"
	| "expiresAt"
	| "rule"
	| "priority"
	| "stop"
	| "actionLabelId"
	| "actionMailboxId"
	| "state"
> &
	Partial<FilterClauses>;

interface ResolvedScopeExpiry {
	scope: FilterItem["scope"];
	expiresAt?: string;
	ttl?: number;
	state: FilterItem["state"];
}

export interface FilterPage {
	items: FilterItem[];
	continuationToken?: string;
}

export interface CreatedFilter {
	filter: FilterItem;
	organizeJob: OrganizeJobRequestItem;
}

interface AccountDeps {
	account: Pick<IAccountRepository, "get">;
}

interface ActionFolderDeps {
	mailbox: Pick<IMailboxRepository, "resolveAccountId"> & {
		get(accountId: string, mailboxId: string): Promise<MailboxItem>;
	};
}

interface ActionLabelDeps {
	label: Pick<ILabelRepository, "get">;
}

interface LabelFolderDeps {
	labelMailbox: Pick<ILabelMailboxRepository, "listByLabel">;
}

const BOTH_MOVES_MESSAGE =
	'This label has folders, so a filter that applies it already moves mail into the label\'s folder. Set actionMailboxId to "None", or pick a label without folders.';

const singleMove = async (
	deps: LabelFolderDeps,
	actions: Pick<FilterItem, "actionLabelId" | "actionMailboxId">,
): Promise<Refusable<null>> => {
	if (
		actions.actionMailboxId === FILTER_NO_ACTION ||
		actions.actionLabelId === FILTER_NO_ACTION
	) {
		return accept(null);
	}
	const folders = await deps.labelMailbox.listByLabel(actions.actionLabelId);
	return folders.length === 0 ? accept(null) : invalid(BOTH_MOVES_MESSAGE);
};

// Only these keys reach the repo, and a key absent from the body stays absent,
// so a rename never bumps ruleChangedAt and a smuggled ttl is dropped.
const pickFilterUpdate = (body: FilterPatch): FilterPatch => {
	const patch: FilterPatch = {};
	if (Object.hasOwn(body, "name")) patch.name = body.name;
	if (Object.hasOwn(body, "scope")) patch.scope = body.scope;
	if (Object.hasOwn(body, "expiresAt")) patch.expiresAt = body.expiresAt;
	if (Object.hasOwn(body, "matchOperator")) {
		patch.matchOperator = body.matchOperator;
	}
	if (Object.hasOwn(body, "literalClauses")) {
		patch.literalClauses = body.literalClauses;
	}
	if (Object.hasOwn(body, "rule")) patch.rule = body.rule;
	if (Object.hasOwn(body, "priority")) patch.priority = body.priority;
	if (Object.hasOwn(body, "stop")) patch.stop = body.stop;
	if (Object.hasOwn(body, "actionLabelId")) {
		patch.actionLabelId = body.actionLabelId;
	}
	if (Object.hasOwn(body, "actionMailboxId")) {
		patch.actionMailboxId = body.actionMailboxId;
	}
	if (Object.hasOwn(body, "state")) patch.state = body.state;
	return patch;
};

// A Temporary filter always carries expiresAt; outside Temporary both
// expiresAt and the table-wide ttl stay absent, or the row would be swept.
const resolveFilterScopeExpiry = (
	current: Pick<FilterItem, "scope" | "expiresAt">,
	patch: FilterPatch,
): Refusable<ResolvedScopeExpiry> => {
	const scope = patch.scope ?? current.scope;

	if (scope !== FilterScope.Temporary) {
		if (Object.hasOwn(patch, "expiresAt") && patch.expiresAt) {
			return invalid(
				"expiresAt only applies to a Temporary filter — switch scope to Temporary to set one.",
			);
		}
		return accept({
			scope,
			expiresAt: undefined,
			ttl: undefined,
			state: FilterState.Active,
		});
	}

	const expiresAt = Object.hasOwn(patch, "expiresAt")
		? patch.expiresAt
		: current.expiresAt;
	if (!expiresAt) {
		return invalid(
			"A Temporary filter needs expiresAt — pick a date, or switch scope to Standing.",
		);
	}

	const ttl = deriveFilterTtl(scope, expiresAt);
	const state =
		new Date(expiresAt).getTime() > Date.now()
			? FilterState.Active
			: FilterState.Expired;

	return accept({ scope, expiresAt, ttl, state });
};

const hasLapsed = (
	filter: Pick<FilterItem, "scope" | "expiresAt">,
	now: number,
): boolean =>
	filter.scope === FilterScope.Temporary &&
	filter.expiresAt !== undefined &&
	new Date(filter.expiresAt).getTime() <= now;

const FOLDERLESS_REASONS: ReadonlySet<FilterItem["disabledReason"]> = new Set([
	FilterDisabledReason.AwaitingFolder,
	FilterDisabledReason.FolderCreateFailed,
]);

const folderlessMessage = (reason: FilterItem["disabledReason"]): string =>
	reason === FilterDisabledReason.AwaitingFolder
		? "This filter has no folder to move mail into yet. Wait for its folder to be created on the mail server, or pick a folder in the rule, then turn it on."
		: "The mail server refused to create this filter's folder. Pick a folder in the rule, then turn it on.";

const RULE_OR_CLAUSES_MESSAGE =
	"Send either rule or matchOperator and literalClauses, not both.";

const NOT_CLAUSES_MESSAGE =
	"This filter has a rule that clauses cannot express. Change it through rule.";

const checkedRule = (rule: FilterRuleV1Item): Refusable<FilterRuleV1Item> => {
	const refusal = filterRuleLimitRefusal(rule);
	return refusal ? invalid(refusal) : accept(narrowFromDomainRule(rule));
};

const patchedRule = (
	current: Pick<FilterItem, "rule">,
	patch: FilterPatch,
): Refusable<Pick<UpdateFilterInput, "rule">> => {
	const editsClauses =
		patch.matchOperator !== undefined || patch.literalClauses !== undefined;
	if (patch.rule !== undefined) {
		if (editsClauses) return invalid(RULE_OR_CLAUSES_MESSAGE);
		const rule = checkedRule(patch.rule);
		return rule.ok ? accept({ rule: rule.value }) : rule;
	}
	if (!editsClauses) return accept({});
	if (!filterRuleHasClauses(current.rule)) return invalid(NOT_CLAUSES_MESSAGE);
	const stored = filterClausesFromRule(current.rule);
	const rule = checkedRule(
		filterRuleFromClauses({
			matchOperator: patch.matchOperator ?? stored.matchOperator,
			literalClauses: patch.literalClauses ?? stored.literalClauses,
		}),
	);
	return rule.ok ? accept({ rule: rule.value }) : rule;
};

export const newFilterRule = (
	filter: Pick<NewFilter, "matchOperator" | "literalClauses" | "rule">,
): Refusable<FilterRuleV1Item> => {
	if (filter.rule !== undefined) {
		if (filter.literalClauses !== undefined) {
			return invalid(RULE_OR_CLAUSES_MESSAGE);
		}
		return checkedRule(filter.rule);
	}
	return checkedRule(
		filterRuleFromClauses({
			matchOperator: filter.matchOperator,
			literalClauses: filter.literalClauses ?? [],
		}),
	);
};

export const resolveFilterUpdate = (
	current: Pick<
		FilterItem,
		| "scope"
		| "expiresAt"
		| "state"
		| "disabledReason"
		| "actionMailboxId"
		| "rule"
	>,
	clausePatch: FilterPatch,
	now: number = Date.now(),
): Refusable<UpdateFilterInput> => {
	const { matchOperator, literalClauses, ...patch } = clausePatch;
	if (patch.state === FilterState.Expired) {
		return invalid(
			"A filter expires through its date, not its state. Set it Active or Disabled, or change its expiry.",
		);
	}
	const folderless =
		current.state === FilterState.Disabled &&
		FOLDERLESS_REASONS.has(current.disabledReason);
	const folder = patch.actionMailboxId ?? current.actionMailboxId;
	const picked = folderless && folder !== FILTER_NO_ACTION;
	const pickedReason = picked
		? { disabledReason: FilterDisabledReason.UserDisabled }
		: {};

	const ruled = patchedRule(current, clausePatch);
	if (!ruled.ok) return ruled;
	const clauses = ruled.value;
	const touchesTiming =
		Object.hasOwn(patch, "scope") || Object.hasOwn(patch, "expiresAt");
	if (!touchesTiming && patch.state === undefined) {
		return accept({ ...patch, ...clauses, ...pickedReason });
	}

	let timing: ResolvedScopeExpiry | undefined;
	if (touchesTiming) {
		const resolved = resolveFilterScopeExpiry(current, patch);
		if (!resolved.ok) return resolved;
		timing = resolved.value;
	}
	const lapsed = timing
		? timing.state === FilterState.Expired
		: hasLapsed(current, now);

	if (patch.state === FilterState.Active && lapsed) {
		return invalid(
			"This filter has expired. Move its date forward or make it Standing to turn it back on.",
		);
	}

	const wanted = patch.state ?? current.state;
	const merged = { ...patch, ...clauses, ...timing };
	if (wanted === FilterState.Disabled) {
		return accept({
			...merged,
			state: FilterState.Disabled,
			// AwaitingFolder turns itself on when the folder arrives, so it cannot
			// stand for a filter the user turned off.
			...(picked || patch.state === FilterState.Disabled
				? { disabledReason: FilterDisabledReason.UserDisabled }
				: {}),
		});
	}
	if (lapsed) {
		return accept({
			...merged,
			state: FilterState.Expired,
			disabledReason: FilterDisabledReason.None,
		});
	}
	if (folderless && folder === FILTER_NO_ACTION) {
		return invalid(folderlessMessage(current.disabledReason));
	}
	return accept({
		...merged,
		state: FilterState.Active,
		disabledReason: FilterDisabledReason.None,
	});
};

// The sentinel means "no move action" and binds to nothing, so it is not
// gated, and neither is a patch that leaves the field alone.
const settledActionFolder = async (
	deps: Pick<ActionFolderDeps, "mailbox">,
	accountId: string,
	actionMailboxId: string | undefined,
): Promise<Refusable<string | undefined>> => {
	if (actionMailboxId === undefined || actionMailboxId === FILTER_NO_ACTION) {
		return accept(actionMailboxId);
	}
	const target = await deps.mailbox.get(accountId, actionMailboxId);
	const inAccount = folderInAccount(target, accountId, "act");
	if (!inAccount.ok) return inAccount;
	const settled = settledFolder(target);
	if (!settled.ok) return settled;
	return accept(actionMailboxId);
};

const existingActionLabel = async (
	deps: ActionLabelDeps,
	accountConfigId: string,
	actionLabelId: string | undefined,
): Promise<Refusable<string | undefined>> => {
	if (actionLabelId === undefined || actionLabelId === FILTER_NO_ACTION) {
		return accept(actionLabelId);
	}
	const exists = await deps.label
		.get(accountConfigId, actionLabelId)
		.then(() => true)
		.catch((err: unknown) => {
			if (err instanceof NotFoundError) return false;
			throw err;
		});
	if (!exists) {
		return invalid(
			`No label with id ${actionLabelId} exists. Pass the labelId of an existing label, or "None" to apply no label.`,
		);
	}
	return accept(actionLabelId);
};

const existingActionFolder = async (
	deps: ActionFolderDeps,
	accountId: string,
	actionMailboxId: string,
): Promise<Refusable<string | undefined>> => {
	if (actionMailboxId === FILTER_NO_ACTION) return accept(actionMailboxId);
	if ((await deps.mailbox.resolveAccountId(actionMailboxId)) === null) {
		return invalid(
			"The folder this filter moves mail into no longer exists. Pick another folder, then turn the filter on.",
		);
	}
	return settledActionFolder(deps, accountId, actionMailboxId);
};

export const listFilters = async (
	deps: AccountDeps & {
		filter: Pick<
			IFilterRepository,
			"listPageByAccountConfig" | "refreshExpiry"
		>;
	},
	accountConfigId: string,
	query: { accountId: string; continuationToken: string | undefined },
): Promise<Refusable<FilterPage>> => {
	const owned = ownedAccount(
		await deps.account.get(query.accountId),
		accountConfigId,
		"read",
	);
	if (!owned.ok) return owned;

	const page = await deps.filter.listPageByAccountConfig(accountConfigId, {
		continuationToken: query.continuationToken,
	});
	// Reading the list lazily expires a lapsed Temporary filter.
	const items = await Promise.all(
		page.items.map((item) => deps.filter.refreshExpiry(item)),
	);
	return accept({ items, continuationToken: page.continuationToken });
};

export const listAccountFilters = async (
	deps: AccountDeps & {
		mailbox: Pick<IMailboxRepository, "resolveAccountId">;
		filter: Pick<IFilterRepository, "listByAccountConfig" | "refreshExpiry">;
	},
	accountConfigId: string,
	accountId: string,
): Promise<Refusable<FilterItem[]>> => {
	const owned = ownedAccount(
		await deps.account.get(accountId),
		accountConfigId,
		"read",
	);
	if (!owned.ok) return owned;
	const filters = await Promise.all(
		(await deps.filter.listByAccountConfig(accountConfigId)).map((item) =>
			deps.filter.refreshExpiry(item),
		),
	);
	const folders = [
		...new Set(
			filters
				.map((filter) => filter.actionMailboxId)
				.filter((mailboxId) => mailboxId !== FILTER_NO_ACTION),
		),
	];
	const owners = new Map(
		await Promise.all(
			folders.map(
				async (mailboxId) =>
					[mailboxId, await deps.mailbox.resolveAccountId(mailboxId)] as const,
			),
		),
	);
	return accept(
		filters.filter(
			(filter) =>
				filter.actionMailboxId === FILTER_NO_ACTION ||
				owners.get(filter.actionMailboxId) === accountId,
		),
	);
};

export const createFilter = async (
	deps: AccountDeps &
		ActionFolderDeps &
		ActionLabelDeps &
		LabelFolderDeps &
		OrganizeJobDeps & { filter: Pick<IFilterRepository, "create"> },
	owner: OrganizeJobOwner,
	input: { accountId: string; filter: NewFilter },
): Promise<Refusable<CreatedFilter>> => {
	const { accountConfigId, userId } = owner;
	const { accountId, filter: rule } = input;
	const filterRule = newFilterRule(rule);
	if (!filterRule.ok) return filterRule;
	const owned = ownedAccount(
		await deps.account.get(accountId),
		accountConfigId,
		"act",
	);
	if (!owned.ok) return owned;
	const scoped = resolveFilterScopeExpiry(
		{ scope: rule.scope, expiresAt: undefined },
		{ scope: rule.scope, expiresAt: rule.expiresAt },
	);
	if (!scoped.ok) return scoped;
	const target = await settledActionFolder(
		deps,
		accountId,
		rule.actionMailboxId,
	);
	if (!target.ok) return target;
	const label = await existingActionLabel(
		deps,
		accountConfigId,
		rule.actionLabelId,
	);
	if (!label.ok) return label;
	const single = await singleMove(deps, rule);
	if (!single.ok) return single;

	const filter = await deps.filter.create({
		accountConfigId,
		name: rule.name,
		scope: scoped.value.scope,
		expiresAt: scoped.value.expiresAt,
		ttl: scoped.value.ttl,
		rule: filterRule.value,
		priority: rule.priority ?? 0,
		stop: rule.stop ?? false,
		actionLabelId: rule.actionLabelId,
		actionMailboxId: rule.actionMailboxId,
	});
	// The new filter's first pass over existing mail.
	const organizeJob = await queueOrganizeJob(deps, {
		accountConfigId,
		userId,
		filterId: filter.filterId,
		startPosition: "",
	});
	return accept({ filter, organizeJob });
};

export const updateFilter = async (
	deps: AccountDeps &
		ActionFolderDeps &
		ActionLabelDeps &
		LabelFolderDeps & {
			filter: Pick<IFilterRepository, "get" | "update">;
		},
	accountConfigId: string,
	input: { accountId: string; filterId: string; patch: FilterPatch },
): Promise<Refusable<FilterItem>> => {
	const { accountId, filterId } = input;
	const owned = ownedAccount(
		await deps.account.get(accountId),
		accountConfigId,
		"act",
	);
	if (!owned.ok) return owned;

	const { actionMailboxId: folder, ...rest } = pickFilterUpdate(input.patch);
	const target = await settledActionFolder(deps, accountId, folder);
	if (!target.ok) return target;
	const label = await existingActionLabel(
		deps,
		accountConfigId,
		rest.actionLabelId,
	);
	if (!label.ok) return label;
	const current = await deps.filter.get(accountConfigId, filterId);
	// A repeated "None" is no decision: the web client sends it with every rule
	// edit, and a filter still awaiting its folder reads as "None" until then.
	const decided =
		folder !== undefined &&
		(folder !== FILTER_NO_ACTION || current.actionMailboxId !== folder);
	const patch: FilterPatch = decided
		? { ...rest, actionMailboxId: folder }
		: rest;
	const single = await singleMove(deps, {
		actionLabelId: patch.actionLabelId ?? current.actionLabelId,
		actionMailboxId: patch.actionMailboxId ?? current.actionMailboxId,
	});
	if (!single.ok) return single;
	const resolved = resolveFilterUpdate(current, patch);
	if (!resolved.ok) return resolved;
	if (
		patch.state === FilterState.Active &&
		patch.actionMailboxId === undefined
	) {
		const existing = await existingActionFolder(
			deps,
			accountId,
			current.actionMailboxId,
		);
		if (!existing.ok) return existing;
	}

	const updated = await deps.filter.update(
		accountConfigId,
		filterId,
		resolved.value,
		decided ? null : undefined,
	);
	return accept(updated);
};
