import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { OrganizeInput } from "@remit/api-openapi-types";
import type {
	CreateOrganizeJobRequestInput,
	FilterItem,
	IAccountRepository,
	IOrganizeJobRequestRepository,
	OrganizeJobRequestItem,
} from "@remit/data-ports";
import { BadRequestError, NotFoundError } from "@remit/data-ports/errors";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import { FilterMatchOperator } from "@remit/domain-enums";
import type { APIGatewayProxyResult } from "aws-lambda";
import type { Context } from "openapi-backend";
import { testApiConfig } from "../config/test-config.js";
import { handleError } from "../error.js";
import { formatResponse } from "../response.js";
import type { RemitClient } from "../service/data-client.js";
import type { QueueName } from "../service/queues.js";
import type {
	HandlerContext,
	OperationHandler,
	OperationIds,
} from "../types.js";
import { OrganizeJobDetailOperations, OrganizeOperations } from "./organize.js";

const input = (over: Partial<OrganizeInput> = {}): OrganizeInput => ({
	matchOperator: FilterMatchOperator.And,
	literalClauses: [],
	actionLabelId: "None",
	actionMailboxId: "None",
	...over,
});

// The matcher returns a body-content (HasWords) refusal as a result (see
// service/organize.test.ts); previewOrganize is the boundary that words it as a
// BadRequestError. Proving the 4xx actually reaches the wire — not just that the
// right class is raised — means proving the shared error handler maps it, since
// a plain Error would otherwise fall through to a 500 (reader #457).
describe("previewOrganize rejected-rule response (reader #457)", () => {
	it("maps a rejected HasWords clause to a 400 naming the reason, not a 500", async () => {
		const error = new BadRequestError(
			"Organize cannot match a body-content (HasWords) clause over the mailbox: it reads only each message's preview, not its body",
		);

		const response = await handleError(error);

		assert.equal(response.statusCode, 400);
		assert.match(JSON.parse(response.body).message, /HasWords/);
	});
});

const SUB = "cognito-sub-995";
const ACCOUNT_CONFIG_ID = deriveAccountConfigId(SUB);
const ACCOUNT_ID = "acc-995";

const createdRows: CreateOrganizeJobRequestInput[] = [];
let fanout: RecordingQueue = recordingQueue();
let client: RemitClient;

const installClient = (trash?: string): void => {
	createdRows.length = 0;
	client = {
		queues: { accountFanout: fanout },
		account: {
			get: async () => ({
				accountId: ACCOUNT_ID,
				accountConfigId: ACCOUNT_CONFIG_ID,
			}),
		} as unknown as IAccountRepository,
		mailboxSpecialUse: {
			resolveTrashRole: async () =>
				trash
					? { kind: "flagged", mailbox: { mailboxId: trash } }
					: { kind: "none" },
		},
		organizeJobRequest: {
			create: async (input: CreateOrganizeJobRequestInput) => {
				createdRows.push(input);
				return {
					...input,
					organizeJobId: `job-${createdRows.length}`,
					state: "Pending",
				} as unknown as OrganizeJobRequestItem;
			},
		} as unknown as IOrganizeJobRequestRepository,
	} as unknown as RemitClient;
};

const authorized = (): HandlerContext<QueueName> => ({
	client,
	config: testApiConfig(),
	identity: {
		kind: "user",
		accountConfigId: ACCOUNT_CONFIG_ID,
		sub: SUB,
		email: "caller@example.com",
	},
});

const createJob: OperationHandler<OperationIds, "accountFanout"> =
	OrganizeOperations.OrganizeOperations_createOrganizeJob;

/** The response the browser receives, error funnel included. */
const postOrganize = async (
	body: OrganizeInput,
): Promise<APIGatewayProxyResult> => {
	const context = {
		request: { params: { accountId: ACCOUNT_ID }, requestBody: body },
	} as unknown as Context;
	return createJob(context, authorized()).then(
		(response) => formatResponse(response),
		(error: unknown) => handleError(error),
	);
};

// A rule the matcher can never honour — a body-content clause — is refused on the request instead of accepted with a 202 for a
// job the worker can only fail (reader #463, #995). The contract now declares
// the 400, so the proof is the response the client gets plus the absence of the
// two side effects a 202 promises: a job row and a queued message.
describe("createOrganizeJob rejected-rule refusal (reader #995)", () => {
	afterEach(() => {
		mock.restoreAll();
	});

	const withStubbedQueue = (): void => {
		fanout = recordingQueue();
		installClient();
	};

	it("refuses a body-content clause with a 400 and creates nothing", async () => {
		withStubbedQueue();

		const response = await postOrganize(
			input({ literalClauses: [{ field: "HasWords", value: "invoice" }] }),
		);

		assert.equal(response.statusCode, 400);
		assert.match(JSON.parse(response.body).message, /HasWords/);
		assert.deepEqual(createdRows, []);
		assert.deepEqual(fanout.sent, []);
	});
});

describe("createOrganizeJob of a delete", () => {
	const deletion = input({
		literalClauses: [{ field: "From", value: "shop@example.com" }],
		actionMailboxId: "\\Trash",
	});

	it("moves to the account's Trash folder", async () => {
		fanout = recordingQueue();
		installClient("mbx-trash");

		const response = await postOrganize(deletion);

		assert.equal(response.statusCode, 202);
		assert.equal(createdRows[0]?.actionMailboxId, "mbx-trash");
	});

	it("asks for a Trash folder when there is none, and creates nothing", async () => {
		fanout = recordingQueue();
		installClient();

		const response = await postOrganize(deletion);

		assert.equal(response.statusCode, 409);
		assert.deepEqual(createdRows, []);
		assert.deepEqual(fanout.sent, []);
	});

	it("refuses the count of another account", async () => {
		fanout = recordingQueue();
		installClient("mbx-trash");
		const startPosition = btoa(
			JSON.stringify({ accountId: "acc-other", until: 1, after: "" }),
		);

		const response = await postOrganize({ ...deletion, startPosition });

		assert.equal(response.statusCode, 400);
		assert.deepEqual(createdRows, []);
	});
});

describe("createOrganizeJob by filterId — Run now (#1354)", () => {
	afterEach(() => {
		mock.restoreAll();
	});

	const standing = (state: FilterItem["state"]): FilterItem => ({
		filterId: "flt-1",
		accountConfigId: ACCOUNT_CONFIG_ID,
		name: "Invoices",
		scope: "Standing",
		state,
		disabledReason: state === "Active" ? "None" : "UserDisabled",
		ruleChangedAt: 1,
		actionChangedAt: 1,
		priority: 0,
		stop: false,
		rule: {
			version: 1,
			test: {
				test: "allof",
				tests: [
					{
						test: "header",
						match: "Contains",
						header: "From",
						key: "billing@example.com",
					},
				],
			},
		},
		actionLabelId: "None",
		actionMailboxId: "mbx-invoices",
		createdAt: 0,
		updatedAt: 0,
	});

	const withFilter = (filter: FilterItem): void => {
		createdRows.length = 0;
		fanout = recordingQueue();
		client = {
			queues: { accountFanout: fanout },
			account: {
				get: async () => ({
					accountId: ACCOUNT_ID,
					accountConfigId: ACCOUNT_CONFIG_ID,
				}),
			},
			filter: {
				get: async () => filter,
			},
			organizeJobRequest: {
				create: async (row: CreateOrganizeJobRequestInput) => {
					createdRows.push(row);
					return { ...row, organizeJobId: "job-run", state: "Pending" };
				},
			},
		} as unknown as RemitClient;
	};

	it("queues a job that names only the filter", async () => {
		withFilter(standing("Active"));

		const response = await postOrganize(input({ filterId: "flt-1" }));

		assert.equal(response.statusCode, 202);
		assert.equal(createdRows[0]?.filterId, "flt-1");
		assert.equal(createdRows[0]?.actionMailboxId, "None");
		assert.deepEqual(createdRows[0]?.rule.test, { test: "allof", tests: [] });
		assert.equal(fanout.sent.length, 1);
	});

	it("answers an unknown filter with a 404 and queues nothing", async () => {
		withFilter(standing("Active"));
		client = {
			queues: { accountFanout: fanout },
			account: {
				get: async () => ({
					accountId: ACCOUNT_ID,
					accountConfigId: ACCOUNT_CONFIG_ID,
				}),
			},
			filter: {
				get: async () => {
					throw new NotFoundError("Filter not found: flt-gone");
				},
			},
		} as unknown as RemitClient;

		const response = await postOrganize(input({ filterId: "flt-gone" }));

		assert.equal(response.statusCode, 404);
		assert.deepEqual(createdRows, []);
		assert.deepEqual(fanout.sent, []);
	});
});

describe("stopOrganizeJob", () => {
	const stopJobOf = async (accountConfigId: string) => {
		installClient();
		const stopped: string[] = [];
		const job = { organizeJobId: "job-1", accountConfigId, state: "Running" };
		client.organizeJobRequest = {
			get: async () => job,
			stop: async (organizeJobId: string) => {
				stopped.push(organizeJobId);
				return { ...job, state: "Stopped" };
			},
		} as unknown as IOrganizeJobRequestRepository;
		const context = {
			request: { params: { accountId: ACCOUNT_ID, organizeJobId: "job-1" } },
		} as unknown as Context;
		const stop =
			OrganizeJobDetailOperations.OrganizeJobDetailOperations_stopOrganizeJob;
		const response = await stop(context, authorized()).then(
			(result) => formatResponse({ ...result }),
			(error: unknown) => handleError(error),
		);
		return { response, stopped };
	};

	it("stops a job of the caller, and leaves one of somebody else alone", async () => {
		const own = await stopJobOf(ACCOUNT_CONFIG_ID);
		assert.equal(own.response.statusCode, 200);
		assert.equal(JSON.parse(own.response.body).state, "Stopped");
		assert.deepEqual(own.stopped, ["job-1"]);

		const others = await stopJobOf("someone-else");
		assert.equal(others.response.statusCode, 404);
		assert.deepEqual(others.stopped, []);
	});
});
