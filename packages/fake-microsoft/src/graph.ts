import type { Answer, HttpRequest } from "@remit/fake-provider";
import { Calendar } from "./calendar.js";
import { GraphError, notCovered } from "./errors.js";
import type { SignIn } from "./sign-in.js";
import { Subscriptions } from "./subscriptions.js";
import type {
	CalendarFacts,
	GuestMessage,
	MicrosoftEvent,
	Place,
} from "./types.js";

export const GRAPH_API = "/v1.0";
export const CALENDARS_PERMISSION =
	"https://graph.microsoft.com/Calendars.ReadWrite";

const PAGE_DEFAULT = 10;
const PAGE_LIMIT = 1000;
const ANSWERS: Record<string, string> = {
	accept: "accepted",
	tentativelyAccept: "tentativelyAccepted",
	decline: "declined",
};
/** Microsoft gives these only to who asks for them by name. */
const ONLY_SELECTED = ["cancelledOccurrences", "exceptionOccurrences"];
const NEWEST_FIRST = "lastModifiedDateTime desc";
const BY_UID = /^iCalUId eq '((?:[^']|'')*)'$/;
const BY_PROPERTY =
	/^singleValueExtendedProperties\/Any\(ep: ep\/id eq '([^']*)' and ep\/value eq '([^']*)'\)$/;

const only = (query: URLSearchParams, covered: string[]) => {
	for (const name of query.keys()) {
		if (!covered.includes(name)) throw notCovered(`parameter ${name} here`);
	}
};

const notFound = () =>
	new GraphError(
		404,
		"ErrorItemNotFound",
		"The specified object was not found in the store.",
	);

/** The calendars of everybody, as Microsoft Graph has them. */
export class Graph {
	readonly subscriptions: Subscriptions;
	readonly messages: GuestMessage[] = [];
	readonly shows = { declined: true, wholeDaysInTheirZone: false };
	readonly #calendars = new Map<string, Calendar[]>();

	constructor(
		readonly signIn: SignIn,
		readonly now: () => number,
	) {
		this.subscriptions = new Subscriptions(now);
	}

	addAccount(account: string) {
		this.#calendars.set(account, []);
		this.addCalendar(account, { name: "Calendar" });
	}

	addCalendar(account: string, facts: CalendarFacts) {
		const calendars = this.#calendarsOf(account);
		calendars.push(
			new Calendar(
				{ ...facts, owner: facts.owner ?? this.#addressOf(account) },
				calendars.length === 0,
				{
					now: this.now,
					messages: this.messages,
					shows: this.shows,
					changed: ({ eventId, changeType }) =>
						this.subscriptions.changed(account, changeType, eventId),
				},
			),
		);
	}

	removeCalendar(account: string, id: string) {
		const calendars = this.#calendarsOf(account);
		calendars.splice(calendars.indexOf(this.at({ account, calendar: id })), 1);
	}

	moveTo(account: string, address: string) {
		const before = this.#addressOf(account);
		for (const { facts } of this.#calendarsOf(account)) {
			if (facts.owner === before) facts.owner = address;
		}
	}

	at({ account, calendar }: Place): Calendar {
		const found = this.#calendarsOf(account).find(({ id, isDefault }) =>
			calendar === undefined ? isDefault : id === calendar,
		);
		if (!found) throw new Error(`no calendar ${calendar}`);
		return found;
	}

	async answer({
		method,
		path,
		query,
		headers,
		body: text,
	}: HttpRequest): Promise<Answer> {
		const account = this.#whoAsks(headers.authorization);
		const [who, ...rest] = path
			.slice(GRAPH_API.length + 1)
			.split("/")
			.map(decodeURIComponent);
		const body = text === "" ? {} : JSON.parse(text);
		if (who === "subscriptions") {
			return this.#subscriptionsApi(method, account, rest, body);
		}
		if (who !== "me") throw notCovered(path);
		const respond = (found: object, status = 200): Answer => ({
			status,
			body: found,
		});
		const { host } = headers;
		const list = (found: object[], byDefault?: number) =>
			respond(pageOf(found, query, `http://${host}${path}`, byDefault));

		const operation = [method, ...rest].join(" ");
		if (operation === "GET calendars") {
			only(query, ["$top", "$skip", "$select"]);
			return list(
				this.#calendarsOf(account).map((one) =>
					selected(one.resource(), query),
				),
			);
		}
		if (operation === "GET events") {
			only(query, ["$filter", "$select", "$top", "$skip"]);
			const events = this.#calendarsOf(account).flatMap((one) => one.list());
			return list(
				this.#filtered(events, query).map((event) =>
					selected(readable(event, headers.prefer), query),
				),
			);
		}

		const [root, ...steps] = rest;
		const calendar = this.#calendarsOf(account).find(({ id, isDefault }) =>
			root === "calendar" ? isDefault : root === "calendars" && id === steps[0],
		);
		if (root !== "calendar" && root !== "calendars") {
			throw notCovered(`${method} ${path}`);
		}
		if (!calendar) throw notFound();
		if (root === "calendars") steps.shift();
		const [events, eventId, action, ...more] = steps;
		if (more.length > 0) throw notCovered(`${method} ${path}`);
		const event = (found: MicrosoftEvent) =>
			selected(readable(found, headers.prefer), query);

		if (events === undefined && method === "GET") {
			only(query, ["$select"]);
			return respond(selected(calendar.resource(), query));
		}
		if (events !== "events") throw notCovered(`${method} ${path}`);
		if (eventId === undefined && method === "GET") {
			only(query, [
				"$select",
				"$top",
				"$skip",
				"$count",
				"$orderby",
				"$filter",
			]);
			return list(
				this.#ordered(this.#filtered(calendar.list(), query), query).map(event),
			);
		}
		if (eventId === undefined && method === "POST") {
			only(query, []);
			return respond(event(calendar.create(body)), 201);
		}
		if (eventId === undefined) throw notCovered(`${method} ${path}`);
		if (action === undefined && method === "GET") {
			only(query, ["$select", "$expand"]);
			return respond(event(expanded(calendar.whole(eventId), query)));
		}
		if (action === undefined && method === "PATCH") {
			only(query, []);
			return respond(event(calendar.change(eventId, body, { byApp: true })));
		}
		if (action === undefined && method === "DELETE") {
			only(query, []);
			calendar.delete(eventId, { byApp: true });
			return { status: 204 };
		}
		if (action === "instances" && method === "GET") {
			only(query, ["startDateTime", "endDateTime", "$select", "$top", "$skip"]);
			const [from, until] = ["startDateTime", "endDateTime"].map((name) =>
				Date.parse(query.get(name) ?? ""),
			) as [number, number];
			if (Number.isNaN(from) || Number.isNaN(until)) {
				throw new GraphError(
					400,
					"ErrorInvalidParameter",
					"This request requires a time window specified by the query string parameters StartDateTime and EndDateTime.",
				);
			}
			return list(calendar.instances(eventId, from, until).map(event));
		}
		const answer = ANSWERS[action ?? ""];
		if (answer !== undefined && method === "POST") {
			calendar.answer(eventId, answer, body);
			return { status: 202 };
		}
		throw notCovered(`${method} ${path}`);
	}

	close() {
		this.subscriptions.calls.close();
	}

	async #subscriptionsApi(
		method: string,
		account: string,
		[id, ...more]: string[],
		body: object,
	): Promise<Answer> {
		if (more.length === 0) {
			if (method === "GET" && id === undefined) {
				return {
					status: 200,
					body: { value: this.subscriptions.list(account) },
				};
			}
			if (method === "POST" && id === undefined) {
				const made = await this.subscriptions.create(account, body);
				return { status: 201, body: made };
			}
			if (method === "DELETE" && id !== undefined) {
				this.subscriptions.delete(account, id);
				return { status: 204 };
			}
		}
		throw notCovered(`${method} on subscriptions`);
	}

	#whoAsks(authorization?: string): string {
		const grant = this.signIn.grantOf(authorization);
		if (!grant) {
			throw new GraphError(
				401,
				"InvalidAuthenticationToken",
				"Access token has expired or is not yet valid.",
			);
		}
		if (!grant.scopes.includes(CALENDARS_PERMISSION)) {
			throw new GraphError(
				403,
				"ErrorAccessDenied",
				"Access is denied. Check credentials and try again.",
			);
		}
		return grant.account.email;
	}

	#calendarsOf(account: string): Calendar[] {
		const calendars = this.#calendars.get(account);
		if (!calendars) throw new Error(`no account ${account}`);
		return calendars;
	}

	#addressOf(account: string): string {
		return this.#calendarsOf(account)[0]?.facts.owner ?? account;
	}

	#filtered(events: MicrosoftEvent[], query: URLSearchParams) {
		const filter = query.get("$filter");
		if (filter === null) return events;
		const uid = filter.match(BY_UID)?.[1]?.replaceAll("''", "'");
		if (uid !== undefined) return events.filter((one) => one.iCalUId === uid);
		const [, id, value] = filter.match(BY_PROPERTY) ?? [];
		if (id === undefined || value === undefined) {
			throw notCovered(`filter ${filter}`);
		}
		return events.filter((event) =>
			event.singleValueExtendedProperties?.some(
				(one) =>
					one.id === id && one.value.toLowerCase() === value.toLowerCase(),
			),
		);
	}

	#ordered(events: MicrosoftEvent[], query: URLSearchParams) {
		const order = query.get("$orderby");
		if (order === null) return events;
		if (order !== NEWEST_FIRST) throw notCovered(`order ${order}`);
		return events.sort((one, other) =>
			one.lastModifiedDateTime < other.lastModifiedDateTime ? 1 : -1,
		);
	}
}

/** One page, with the address of the next. */
const pageOf = (
	found: object[],
	query: URLSearchParams,
	address: string,
	byDefault = PAGE_DEFAULT,
) => {
	const top = Number(query.get("$top") ?? byDefault);
	const skip = Number(query.get("$skip") ?? 0);
	if (!(top >= 1 && top <= PAGE_LIMIT)) {
		throw new GraphError(400, "ErrorInvalidParameter", "Invalid $top.");
	}
	const next = new URL(address);
	next.search = query.toString();
	next.searchParams.set("$skip", String(skip + top));
	return {
		...(query.get("$count") === "true" && { "@odata.count": found.length }),
		value: found.slice(skip, skip + top),
		...(found.length > skip + top && { "@odata.nextLink": next.href }),
	};
};

/** A description comes as HTML, unless the request prefers text. */
const readable = (event: MicrosoftEvent, prefer?: string | string[]) => {
	if (prefer === undefined) return event;
	if (prefer !== 'outlook.body-content-type="text"') {
		throw notCovered(`preference ${prefer}`);
	}
	const text = (one: MicrosoftEvent): MicrosoftEvent => ({
		...one,
		body: one.body && {
			contentType: "text",
			content: one.body.content.replace(/<[^>]*>/g, ""),
		},
		...(one.exceptionOccurrences && {
			exceptionOccurrences: one.exceptionOccurrences.map(text),
		}),
	});
	return text(event);
};

/** The changed dates come only when a request selects and expands them. */
const expanded = (event: MicrosoftEvent, query: URLSearchParams) => {
	const expand = query.get("$expand");
	if (expand === null) return { ...event, exceptionOccurrences: undefined };
	if (expand !== "exceptionOccurrences") throw notCovered(`$expand ${expand}`);
	return event;
};

const selected = (
	resource: object & { changeKey?: string; exceptionOccurrences?: object[] },
	query: URLSearchParams,
): object => {
	const { changeKey } = resource;
	const names = query.get("$select")?.split(",");
	const shown = Object.entries(resource).filter(([name]) =>
		names
			? name === "id" || names.includes(name)
			: !ONLY_SELECTED.includes(name) &&
				name !== "singleValueExtendedProperties",
	);
	return {
		...(changeKey && { "@odata.etag": `W/"${changeKey}"` }),
		...Object.fromEntries(shown),
		...(names?.includes("exceptionOccurrences") &&
			resource.exceptionOccurrences && {
				exceptionOccurrences: resource.exceptionOccurrences.map((one) =>
					selected(one, query),
				),
			}),
	};
};
