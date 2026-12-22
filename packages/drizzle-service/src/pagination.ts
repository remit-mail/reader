import type { ResultList } from "@remit/data-ports";
import { encodeToken } from "@remit/data-ports/continuation-token";

export {
	decodeToken,
	encodeToken,
} from "@remit/data-ports/continuation-token";

export function resultList<T>(
	items: T[],
	limit: number | undefined,
	lastKey?: Record<string, unknown>,
): ResultList<T> {
	const continuationToken =
		lastKey && limit !== undefined && items.length === limit
			? encodeToken(lastKey)
			: undefined;
	return { items, continuationToken };
}
