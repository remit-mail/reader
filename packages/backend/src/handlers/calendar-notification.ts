import { NotFoundError } from "@remit/data-ports/errors";
import { defaultErrorCode } from "../error.js";
import { rawApiResponse } from "../response.js";
import {
	readReport,
	requestReportedCalendars,
} from "../service/calendar-watch.js";
import type { PublicOperationHandler } from "../types.js";

/** A query key that was sent more than once counts once. */
const queryOf = (query: Record<string, string | string[]>): URLSearchParams =>
	new URLSearchParams(
		Object.entries(query).map(([name, value]) => [name, [value].flat()[0]]),
	);

/**
 * A provider's call that something changed in a calendar. Anybody can call this,
 * so nothing is looked up before a signed text is checked, and an address check
 * only gets its own text back. A call that gets lost, or whose read can't be
 * queued, loses no change: the next read has it too.
 */
export const receiveCalendarNotification: PublicOperationHandler<
	"calendar"
> = async (context, { client, config }) => {
	const { provider: key } = context.request.params as { provider: string };
	const listed = (await config.providers()).find(
		({ provider }) => provider.key === key,
	);
	if (!listed?.provider.calendar) throw new NotFoundError("Not found");

	const notification = listed.provider.calendar.readNotification({
		headers: new Headers(context.request.headers as Record<string, string>),
		query: queryOf(context.request.query as Record<string, string | string[]>),
		body: String(context.request.body ?? ""),
	});
	if (notification.kind === "AddressCheck") {
		return rawApiResponse({
			statusCode: 200,
			headers: {
				"Content-Type": "text/plain; charset=utf-8",
				"X-Content-Type-Options": "nosniff",
			},
			body: notification.answer,
		});
	}
	const { signedTexts } = notification;
	if (signedTexts.length === 0) return { statusCode: 204 };
	const signIn = listed.client;
	const reported = [...new Set(signedTexts)].flatMap(
		(text) => (signIn && readReport(text, signIn)) ?? [],
	);
	if (reported.length === 0) {
		return {
			statusCode: 401,
			body: { code: defaultErrorCode(401), message: "Unauthorized" },
		};
	}
	for (const one of reported) {
		await requestReportedCalendars(client, one, Date.now());
	}
	return { statusCode: 204 };
};
