import type {
	CreateLabelInput,
	LabelItem,
	ResultList,
	UpdateLabelInput,
} from "../types.js";

export interface ILabelRepository {
	create(input: CreateLabelInput): Promise<LabelItem>;
	/** Gives the label of exactly that name its color, creating it when there is none. */
	upsertByName(input: CreateLabelInput): Promise<LabelItem>;
	get(accountConfigId: string, labelId: string): Promise<LabelItem>;
	update(
		accountConfigId: string,
		labelId: string,
		input: UpdateLabelInput,
	): Promise<LabelItem>;
	delete(accountConfigId: string, labelId: string): Promise<void>;
	listByAccountConfig(accountConfigId: string): Promise<LabelItem[]>;
	/**
	 * A single signed page of an account config's labels (issue #26), mirroring
	 * `IFilterRepository.listPageByAccountConfig` — the settings-page/API list.
	 */
	listPageByAccountConfig(
		accountConfigId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<LabelItem>>;
	/** Up to `limit` labels in id order, starting after the id `after`. */
	listInIdOrder(
		accountConfigId: string,
		options: { after?: string; limit: number },
	): Promise<LabelItem[]>;
	findByNormalizedName(
		accountConfigId: string,
		normalizedName: string,
	): Promise<LabelItem | null>;
}
