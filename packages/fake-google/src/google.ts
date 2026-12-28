import { randomInt } from "node:crypto";
import {
	type Answer,
	type Client,
	type HttpRequest,
	Mail,
	type ProviderError,
	StandIn,
} from "@remit/fake-provider";
import { Calendar, pageSize } from "./calendar.js";
import { ApiError, notCovered, SignInError } from "./errors.js";
import { GMAIL } from "./gmail.js";
import { Reports } from "./reports.js";
import { SignIn } from "./sign-in.js";
import type {
	Controls,
	GuestMessage,
	MailStore,
	Place,
	SignInAnswer,
} from "./types.js";

const SCOPE = "https://www.googleapis.com/auth/calendar";
const LIST_SCOPES = [
	SCOPE,
	`${SCOPE}.readonly`,
	`${SCOPE}.calendarlist`,
	`${SCOPE}.calendarlist.readonly`,
];
const WRITE_SCOPES = [SCOPE, `${SCOPE}.events`];
const READ_SCOPES = [
	...WRITE_SCOPES,
	`${SCOPE}.readonly`,
	`${SCOPE}.events.readonly`,
];
const API = "/calendar/v3";

const TOKEN = "/token";

export class Google extends StandIn<SignInAnswer> {
	readonly signIn: SignIn;
	readonly mail: Mail;
	readonly reports: Reports;
	readonly #calendars = new Map<string, Calendar[]>();
	readonly #messages: GuestMessage[] = [];

	constructor(client: Client, mailStore?: MailStore) {
		super();
		this.signIn = new SignIn(client, this.now);
		this.mail = new Mail(this.signIn, GMAIL, mailStore);
		this.reports = new Reports(this.now);
	}

	readonly controls: Controls = {
		...this.sharedControls,
		addAccount: ({ email, id, timeZone }) => {
			this.signIn.addAccount(
				email,
				id ?? `1${Array.from({ length: 20 }, () => randomInt(10)).join("")}`,
			);
			this.#calendars.set(email, []);
			this.controls.addCalendar(email, { id: email, timeZone, selected: true });
		},
		addCalendar: (account, entry) => {
			this.#calendarsOf(account).push(
				new Calendar(withoutUndefined(entry), {
					now: this.now,
					isAtGoogle: (email) => this.signIn.hasAccount(email),
					messages: this.#messages,
					changed: (calendar) => this.reports.changed(calendar),
				}),
			);
		},
		removeCalendar: (account, calendarId) => {
			const calendars = this.#calendarsOf(account);
			calendars.splice(
				calendars.indexOf(this.#at({ account, calendar: calendarId })),
				1,
			);
		},
		accessToken: (account) =>
			this.signIn.accessTokenOf(account, [
				`${SCOPE}.calendarlist.readonly`,
				`${SCOPE}.events`,
			]),
		addEvent: (place, event, { hidden } = {}) =>
			this.#at(place).add(event, hidden),
		changeEvent: (place, eventId, patch) =>
			this.#at(place).patch(eventId, patch),
		deleteEvent: (place, eventId) => this.#at(place).delete(eventId),
		expireCursors: (place) => this.#at(place).expireCursors(),
		routeReports: (origin, to) => {
			this.reports.routes.set(new URL(origin).origin, to);
		},
		loseNextReport: (times = 1) => {
			this.reports.toLose += times;
		},
		limitReports: (seconds) => {
			this.reports.limitSeconds = seconds;
		},
		messages: () => this.#messages,
		reports: () => this.reports.sent,
	};

	answer(request: HttpRequest): Answer {
		const { method, path, query, body } = request;
		if (method === "GET" && path === "/o/oauth2/v2/auth") {
			return { status: 302, location: this.signIn.authorize(query) };
		}
		if (method === "POST" && path === TOKEN) {
			const tokens = this.signIn.token(new URLSearchParams(body));
			return { status: 200, body: tokens };
		}
		const result = this.#calendarApi(request);
		return { status: result ? 200 : 204, body: result };
	}

	refusal(path: string, status: number, reason: string): ProviderError {
		const Refusal = path === TOKEN ? SignInError : ApiError;
		return new Refusal(status, reason, reason);
	}

	override close(): void {
		this.reports.close();
		super.close();
	}

	/** The Calendar API. Undefined is an answer without a body. */
	#calendarApi({
		method,
		path,
		query,
		headers: { authorization, "if-match": ifMatch },
		body: text,
	}: HttpRequest): object | undefined {
		const body = text === "" ? {} : JSON.parse(text);
		if (!path.startsWith(`${API}/`)) throw notCovered(path);
		const [collection, ...rest] = path
			.slice(API.length + 1)
			.split("/")
			.map(decodeURIComponent);

		const calendarList = `${API}/users/me/calendarList`;
		if (method === "GET" && path === calendarList) {
			return this.#calendarList(
				this.signIn.authorized(authorization, LIST_SCOPES),
				query,
			);
		}
		if (method === "GET" && path === `${calendarList}/primary`) {
			const account = this.signIn.authorized(authorization, LIST_SCOPES);
			return this.#listed(account, this.#at({ account }));
		}
		const [calendarId, events, eventId, action, ...more] = rest;
		if (collection !== "calendars" || events !== "events" || more.length > 0) {
			throw notCovered(`${method} ${path}`);
		}
		const isWatch = method === "POST" && eventId === "watch";
		const reads = method === "GET" || isWatch;
		const account = this.signIn.authorized(
			authorization,
			reads ? READ_SCOPES : WRITE_SCOPES,
		);
		const calendar = this.#find(account, calendarId);
		if (calendar === undefined) {
			throw new ApiError(404, "notFound", "Not Found");
		}
		const write = { query, ifMatch };
		const operation = [method, eventId && ":id", action]
			.filter(Boolean)
			.join(" ");
		if (isWatch) return this.reports.watch(calendar, body, query);
		if (operation === "GET") return calendar.list(query);
		if (operation === "POST") return calendar.insert(body, query);
		if (eventId !== undefined) {
			if (operation === "GET :id") return calendar.get(eventId, query);
			if (operation === "GET :id instances") {
				return calendar.instances(eventId, query);
			}
			if (operation === "PATCH :id") {
				return calendar.patch(eventId, body, write);
			}
			if (operation === "PUT :id") {
				return calendar.update(eventId, body, write);
			}
			if (operation === "DELETE :id") {
				calendar.delete(eventId, write);
				return undefined;
			}
		}
		throw notCovered(`${method} ${path}`);
	}

	#calendarList(account: string, query: URLSearchParams) {
		for (const name of query.keys()) {
			if (!["maxResults", "pageToken", "showHidden"].includes(name)) {
				throw notCovered(`parameter ${name} on the list of calendars`);
			}
		}
		const listed = this.#calendarsOf(account).filter(
			({ entry }) => query.get("showHidden") === "true" || !entry.hidden,
		);
		const from = Number(query.get("pageToken") ?? 0);
		const to = from + pageSize(query, 100, 250);
		return {
			kind: "calendar#calendarList",
			items: listed
				.slice(from, to)
				.map((calendar) => this.#listed(account, calendar)),
			...(listed.length > to && { nextPageToken: String(to) }),
		};
	}

	#listed(account: string, { entry }: Calendar) {
		return {
			kind: "calendar#calendarListEntry",
			...entry,
			...(entry.id === account && { primary: true }),
		};
	}

	#calendarsOf(account: string): Calendar[] {
		const calendars = this.#calendars.get(account);
		if (calendars === undefined) throw new Error(`no account ${account}`);
		return calendars;
	}

	#find(account: string, calendarId = "primary"): Calendar | undefined {
		const id = calendarId === "primary" ? account : calendarId;
		return this.#calendarsOf(account).find(({ entry }) => entry.id === id);
	}

	#at({ account, calendar }: Place): Calendar {
		const found = this.#find(account, calendar);
		if (found === undefined) throw new Error(`no calendar ${calendar}`);
		return found;
	}
}

const withoutUndefined = <T extends object>(value: T): T =>
	JSON.parse(JSON.stringify(value));
