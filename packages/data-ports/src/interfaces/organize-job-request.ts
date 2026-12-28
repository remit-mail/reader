import type {
	CreateOrganizeJobRequestInput,
	OrganizeJobRequestItem,
	ResultList,
	UpdateOrganizeJobRequestInput,
} from "../types.js";

export interface IOrganizeJobRequestRepository {
	create(input: CreateOrganizeJobRequestInput): Promise<OrganizeJobRequestItem>;
	get(organizeJobId: string): Promise<OrganizeJobRequestItem>;
	/** A stopped job becomes Stopped instead of Pending or Running. It can still end. */
	update(
		organizeJobId: string,
		input: UpdateOrganizeJobRequestInput,
	): Promise<OrganizeJobRequestItem>;
	/**
	 * Stops a job. One that is Running is Stopping until its page has ended, so its
	 * counts are final once it is Stopped. One that has ended stays as it is.
	 */
	stop(organizeJobId: string): Promise<OrganizeJobRequestItem>;
	listByAccountConfig(
		accountConfigId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<OrganizeJobRequestItem>>;
}
