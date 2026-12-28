import { randomInt } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { Calendar, pageSize } from "./calendar.js";
import { ApiError, notCovered } from "./errors.js";
import { Mail } from "./mail.js";
import { Reports } from "./reports.js";
import { type Client, SignIn } from "./sign-in.js";
import type {
	Controls,
	Failure,
	GuestMessage,
	MailStore,
	Place,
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

export interface ApiRequest {
	method: string;
	path: string;
	query: URLSearchParams;
	authorization?: string;
	ifMatch?: string;
	body: Record<string, unknown>;
}

/** Everything the stand-in knows. It lives in memory and ends with the process. */
export class Google {
	readonly signIn: SignIn;
	readonly mail: Mail;
	readonly reports: Reports;
	readonly failures: Failure[] = [];
	#waitMs = 0;
	#goOn = Promise.withResolvers<void>();
	readonly #calendars = new Map<string, Calendar[]>();
	readonly #messages: GuestMessage[] = [];
	#ahead = 0;

	constructor(client: Client, mailStore?: MailStore) {
		const now = () => Date.now() + this.#ahead;
		this.signIn = new SignIn(client, now);
		this.mail = new Mail(this.signIn, mailStore);
		this.reports = new Reports(now);
	}

	readonly controls: Omit<Controls, "requests"> = {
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
					now: this.signIn.now,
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
		nextSignIn: (answer) => this.signIn.answerNext(answer),
		accessToken: (account) =>
			this.signIn.accessTokenOf(account, [
				`${SCOPE}.calendarlist.readonly`,
				`${SCOPE}.events`,
			]),
		endSignIn: (account) => this.signIn.end(account),
		addEvent: (place, event, { hidden } = {}) =>
			this.#at(place).add(event, hidden),
		changeEvent: (place, eventId, patch) =>
			this.#at(place).patch(eventId, patch),
		deleteEvent: (place, eventId) => this.#at(place).delete(eventId),
		expireCursors: (place) => this.#at(place).expireCursors(),
		mailServers: () => this.mail.addresses(),
		refuseNextLogin: (server) => {
			this.mail.refusals.push(server);
		},
		sentMails: () => this.mail.sent,
		failNext: (failure) => {
			for (let left = failure.times ?? 1; left > 0; left -= 1) {
				this.failures.push(failure);
			}
		},
		slowDown: (milliseconds) => {
			this.#waitMs = milliseconds;
			this.#goOn.resolve();
			this.#goOn = Promise.withResolvers();
		},
		passTime: (seconds) => {
			this.#ahead += seconds * 1000;
		},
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

	/** Waits as long as a test asked for. */
	async takeTime(): Promise<void> {
		if (this.#waitMs === 0) return;
		await Promise.race([
			wait(this.#waitMs, undefined, { ref: false }),
			this.#goOn.promise,
		]);
	}

	/** The failure a test asked for this request, which is then used up. */
	failureOf(method: string, path: string): Failure["with"] | undefined {
		const index = this.failures.findIndex(
			(failure) =>
				(failure.method ?? method) === method &&
				path.includes(failure.path ?? ""),
		);
		return index < 0 ? undefined : this.failures.splice(index, 1)[0]?.with;
	}

	/** The Calendar API. Undefined is an answer without a body. */
	answer(request: ApiRequest): object | undefined {
		const { method, path, query, authorization, ifMatch, body } = request;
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
