import { requireOperator } from "../auth.js";
import type {
	HandlerContext,
	OperationHandler,
	PeopleOperationIds,
} from "../types.js";

/** No host manages people over the API. The app still has a page that asks. */
const notConfigured = async () => ({
	statusCode: 404,
	body: {
		code: "not_found",
		message: "People management is not configured",
	},
});

const operatorOnly = async (_context: unknown, ctx: HandlerContext) => {
	requireOperator(ctx);
	return notConfigured();
};

export const PeopleOperations: Record<
	PeopleOperationIds,
	OperationHandler<PeopleOperationIds>
> = {
	PeopleOperations_listPeople: notConfigured,
	PeopleOperations_listAudit: operatorOnly,
	PeopleOperations_invitePerson: operatorOnly,
	PeopleOperations_revokeInvite: operatorOnly,
	PeopleOperations_createStepUp: notConfigured,
	PeopleOperations_signOutPerson: notConfigured,
	PeopleOperations_updatePerson: notConfigured,
	PeopleOperations_createPasswordReset: notConfigured,
	PeopleOperations_resetPersonFactors: operatorOnly,
};
