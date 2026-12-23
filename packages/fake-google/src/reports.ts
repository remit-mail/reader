import type { Calendar } from "./calendar.js";
import { ApiError, notCovered } from "./errors.js";
import type { ChangeReport } from "./types.js";

const DAY = 24 * 60 * 60;

interface Channel {
	id: string;
	calendar: Calendar;
	resourceUri: string;
	address: URL;
	token?: string;
	until: number;
	messages: number;
}

interface WatchBody {
	id?: string;
	type?: string;
	address?: string;
	token?: string;
	/** Epoch milliseconds, which JSON may also hold as text. */
	expiration?: number | string;
	params?: { ttl?: string };
}

const refused = (message: string, reason = "invalid") =>
	new ApiError(400, reason, message);

export class Reports {
	readonly sent: ChangeReport[] = [];
	limitSeconds = 30 * DAY;
	/** How many of the next calls get lost. */
	toLose = 0;
	readonly routes = new Map<string, string>();
	readonly #channels = new Map<string, Channel>();
	readonly #closing = new AbortController();

	constructor(readonly now: () => number) {}

	watch(calendar: Calendar, body: WatchBody, query: URLSearchParams) {
		for (const name of query.keys()) {
			throw notCovered(`parameter ${name} on a watch`);
		}
		const { id, type, token, params, expiration } = body;
		if (!id || id.length > 64) throw refused("Invalid channel id.");
		if (this.#channels.has(id)) {
			throw refused(`Channel id ${id} not unique`, "channelIdNotUnique");
		}
		if (type !== "web_hook" && type !== "webhook") {
			throw refused("Unknown channel type.");
		}
		if (token !== undefined && token.length > 256) {
			throw refused("Channel token is too long.");
		}
		if (!body.address?.startsWith("https://")) {
			throw refused(
				`WebHook callback must be HTTPS: ${body.address}`,
				"push.webhookUrlNotHttps",
			);
		}
		const now = this.now();
		const asked = expiration ?? now + Number(params?.ttl ?? 7 * DAY) * 1000;
		const channel: Channel = {
			id,
			calendar,
			resourceUri: `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendar.entry.id)}/events?alt=json`,
			address: new URL(body.address),
			token,
			until: Math.min(Number(asked), now + this.limitSeconds * 1000),
			messages: 0,
		};
		this.#channels.set(id, channel);
		void this.#call(channel, "sync");
		return {
			kind: "api#channel",
			id,
			resourceId: calendar.resourceId,
			resourceUri: channel.resourceUri,
			token,
			expiration: String(channel.until),
		};
	}

	changed(calendar: Calendar) {
		for (const channel of this.#channels.values()) {
			if (channel.calendar === calendar && channel.until > this.now()) {
				void this.#call(channel, "exists");
			}
		}
	}

	close() {
		this.#closing.abort();
	}

	async #call(channel: Channel, state: ChangeReport["state"]) {
		const { id, calendar, address, token, until, resourceUri } = channel;
		const report: ChangeReport = {
			channelId: id,
			calendarId: calendar.entry.id,
			state,
			outcome: "Sending",
		};
		this.sent.push(report);
		// The first is 1. After that they go up, with gaps.
		channel.messages += channel.messages === 0 ? 1 : 7;
		if (state === "exists" && this.toLose > 0) {
			this.toLose -= 1;
			report.outcome = "Lost";
			return;
		}
		const to = this.routes.get(address.origin);
		if (to === undefined) {
			report.outcome = "NoRoute";
			return;
		}
		report.outcome = await fetch(
			new URL(`${address.pathname}${address.search}`, to),
			{
				method: "POST",
				redirect: "manual",
				signal: this.#closing.signal,
				headers: {
					"user-agent": "APIs-Google",
					"x-goog-channel-id": id,
					...(token !== undefined && { "x-goog-channel-token": token }),
					"x-goog-channel-expiration": new Date(until).toUTCString(),
					"x-goog-resource-id": calendar.resourceId,
					"x-goog-resource-uri": resourceUri,
					"x-goog-resource-state": state,
					"x-goog-message-number": String(channel.messages),
				},
			},
		).then(
			async (response) => {
				await response.arrayBuffer();
				return response.status;
			},
			() => "Unreachable" as const,
		);
	}
}
