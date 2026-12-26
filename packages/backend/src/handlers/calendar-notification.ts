import { NotFoundError } from "@remit/data-ports/errors";
import { defaultErrorCode } from "../error.js";
import {
	readReport,
	requestReportedCalendar,
} from "../service/calendar-watch.js";
import type { PublicOperationHandler } from "../types.js";

/**
 * A provider's call that a calendar changed. Anybody can call this, so nothing
 * is looked up before the signed text is checked. A call that gets lost, or whose
 * read can't be queued, loses no change: the next read has it too.
 */
export const receiveCalendarNotification: PublicOperationHandler<
	"calendar"
> = async (context, { client, config }) => {
	const { provider: key } = context.request.params as { provider: string };
	const listed = (await config.providers()).find(
		({ provider }) => provider.key === key,
	);
	if (!listed?.provider.calendar) throw new NotFoundError("Not found");

	const text = listed.provider.calendar.readNotification(
		new Headers(context.request.headers as Record<string, string>),
	);
	if (text === null) return { statusCode: 204 };
	const reported = listed.client && readReport(text, listed.client);
	if (!reported) {
		return {
			statusCode: 401,
			body: { code: defaultErrorCode(401), message: "Unauthorized" },
		};
	}
	await requestReportedCalendar(client, reported, Date.now());
	return { statusCode: 204 };
};
