import type {
	CreateOrganizeJobRequestInput,
	OrganizeJobRequestItem,
	ResultList,
	UpdateOrganizeJobRequestInput,
} from "../types.js";

export interface IOrganizeJobRequestRepository {
	create(input: CreateOrganizeJobRequestInput): Promise<OrganizeJobRequestItem>;
	get(organizeJobId: string): Promise<OrganizeJobRequestItem>;
	/** A job that was stopped can still end, and doesn't go back to Pending or Running. */
	update(
		organizeJobId: string,
		input: UpdateOrganizeJobRequestInput,
	): Promise<OrganizeJobRequestItem>;
	/** Stops a job that is Pending or Running. One that has ended stays as it is. */
	stop(organizeJobId: string): Promise<OrganizeJobRequestItem>;
	listByAccountConfig(
		accountConfigId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<OrganizeJobRequestItem>>;
}
