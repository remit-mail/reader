import { defaultErrorCode } from "./error.js";
import { withPartition } from "./partition.js";
import type { UserIdentity } from "./types.js";

/** Answer to the page: whose mail this is. */
export interface PageSession {
	/** The accountConfigId. Saved mail of another key is removed. */
	partitionKey: string;
	/** When the sign-in ends, in milliseconds. */
	expiresAt: number | null;
}

/** `/api/session`, for a person the host knows. */
export const servePageSession = (
	method: string,
	{
		accountConfigId,
		expiresAt,
	}: Pick<UserIdentity, "accountConfigId" | "expiresAt">,
): Response => {
	if (method !== "GET") {
		return Response.json(
			{ code: defaultErrorCode(405), message: "Read the session with GET" },
			{ status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } },
		);
	}
	const session: PageSession = {
		partitionKey: accountConfigId,
		expiresAt: expiresAt ?? null,
	};
	return withPartition(
		Response.json(session, { headers: { "Cache-Control": "no-store" } }),
		accountConfigId,
	);
};
