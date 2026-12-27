import type { ConnectedAppListResponse } from "@remit/api-openapi-types";
import type { ConnectedApps } from "@remit/auth-service/connected-apps";
import { NotFoundError } from "@remit/data-ports/errors";
import type { Context } from "openapi-backend";
import type {
	ConnectedAppOperationIds,
	HandlerContext,
	OperationHandler,
} from "../types.js";

const connectedAppsOf = ({ connectedApps }: HandlerContext): ConnectedApps => {
	if (!connectedApps) throw new NotFoundError("This server has no connector");
	return connectedApps;
};

export const ConnectedAppOperations: Record<
	ConnectedAppOperationIds,
	OperationHandler<ConnectedAppOperationIds>
> = {
	ConnectedAppOperations_listConnectedApps: async (
		_context: Context,
		ctx: HandlerContext,
	): Promise<ConnectedAppListResponse> => ({
		items: await connectedAppsOf(ctx).list(ctx.identity.sub),
	}),

	ConnectedAppOperations_disconnectApp: async (
		context: Context,
		ctx: HandlerContext,
	) => {
		const { clientId } = context.request.params as { clientId: string };
		await connectedAppsOf(ctx).disconnect(ctx.identity.sub, clientId);
		return { statusCode: 204 };
	},
};
