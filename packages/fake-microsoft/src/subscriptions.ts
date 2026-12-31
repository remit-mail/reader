import { randomUUID } from "node:crypto";
import { Calls } from "@remit/fake-provider";
import type { ChangeType } from "./calendar.js";
import { GraphError, notCovered } from "./errors.js";
import type { ChangeReport } from "./types.js";

/** https://learn.microsoft.com/en-us/graph/api/resources/subscription#subscription-lifetime */
const LONGEST_MS = 10_080 * 60_000;
const CLIENT_STATE_LIMIT = 128;
/** How long before the end of an access token the warning goes out. */
const WARNING_MS = 15 * 60_000;

interface Subscription {
	id: string;
	account: string;
	resource: string;
	changeType: string;
	notificationUrl: string;
	clientState?: string;
	lifecycleNotificationUrl?: string;
	expirationDateTime: string;
	/** The end of the access token that its reports rest on. */
	tokenUntil: number;
	/** Whether the warning about that end went out. */
	isWarned: boolean;
}

type Asked = Partial<Subscription>;

/** What Microsoft tells about one. */
const shown = ({
	account: _account,
	tokenUntil: _tokenUntil,
	isWarned: _isWarned,
	...one
}: Subscription) => one;

const refused = (message: string) =>
	new GraphError(400, "InvalidRequest", message);

const gone = () =>
	new GraphError(404, "ResourceNotFound", "The object was not found.");

/** https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks */
export class Subscriptions {
	readonly sent: ChangeReport[] = [];
	readonly calls = new Calls();
	#all: Subscription[] = [];

	constructor(readonly now: () => number) {}

	/** What one person asked for. Microsoft doesn't give the `clientState` back. */
	list(account: string) {
		return this.#livingOf(account).map((one) => ({
			...shown(one),
			clientState: null,
		}));
	}

	async create(account: string, tokenUntil: number, asked: Asked) {
		const { resource, changeType = "", notificationUrl = "" } = asked;
		const { clientState, lifecycleNotificationUrl } = asked;
		if (resource !== "me/events" && resource !== "/me/events") {
			throw notCovered(`reports of ${resource}`);
		}
		const addresses = [notificationUrl, lifecycleNotificationUrl].filter(
			(address) => address !== undefined,
		);
		if (!addresses.every((address) => address.startsWith("https://"))) {
			throw refused("Subscription notification URL must be HTTPS.");
		}
		if ((clientState?.length ?? 0) > CLIENT_STATE_LIMIT) {
			throw refused("clientState is too long.");
		}
		const expirationDateTime = this.#endOf(asked);
		const kindsOf = (one: string) => one.split(",").sort().join();
		const same = this.#livingOf(account).find(
			(one) => kindsOf(one.changeType) === kindsOf(changeType),
		);
		if (same) {
			throw new GraphError(
				409,
				"ExtensionError",
				`Subscription Id ${same.id} already exists for the requested combination`,
			);
		}
		const id = randomUUID();
		for (const address of addresses) await this.#check(id, address);
		const made: Subscription = {
			id,
			account,
			resource,
			changeType,
			notificationUrl,
			clientState,
			lifecycleNotificationUrl,
			expirationDateTime,
			tokenUntil,
			isWarned: false,
		};
		this.#all.push(made);
		return shown(made);
	}

	/**
	 * Moves the end, and lets the reports rest on this access token from now on.
	 * https://learn.microsoft.com/en-us/graph/api/subscription-update
	 */
	renew(account: string, tokenUntil: number, id: string, asked: Asked) {
		const { expirationDateTime: _, lifecycleNotificationUrl, ...more } = asked;
		if (lifecycleNotificationUrl !== undefined) {
			throw refused("lifecycleNotificationUrl can't be added later.");
		}
		if (Object.keys(more).length > 0) {
			throw notCovered(`a change of ${Object.keys(more)}`);
		}
		const one = this.#livingOf(account).find((living) => living.id === id);
		if (!one) throw gone();
		one.expirationDateTime = this.#endOf(asked);
		one.tokenUntil = tokenUntil;
		one.isWarned = false;
		return shown(one);
	}

	/**
	 * Warns once per access token, shortly before it ends:
	 * https://learn.microsoft.com/en-us/graph/change-notifications-lifecycle-events
	 */
	warn() {
		for (const one of this.#all) {
			const { lifecycleNotificationUrl, isWarned } = one;
			if (!lifecycleNotificationUrl || isWarned || !this.#isLiving(one))
				continue;
			const left = one.tokenUntil - this.now();
			if (left <= 0 || left > WARNING_MS) continue;
			one.isWarned = true;
			void this.#send(one, "Warning", lifecycleNotificationUrl, {
				lifecycleEvent: "reauthorizationRequired",
			});
		}
	}

	delete(account: string, id: string) {
		if (!this.#livingOf(account).some((one) => one.id === id)) {
			throw gone();
		}
		this.#all = this.#all.filter((one) => one.id !== id);
	}

	/** Every sign-in of this person ended, and its reports with it. */
	end(account: string) {
		this.#all = this.#all.filter((one) => one.account !== account);
	}

	changed(account: string, changeType: ChangeType, eventId: string) {
		for (const one of this.#livingOf(account)) {
			// Microsoft goes on trying for four hours. This is stricter.
			if (one.tokenUntil <= this.now()) continue;
			if (one.changeType.split(",").includes(changeType)) {
				void this.#report(one, changeType, eventId);
			}
		}
	}

	#livingOf(account: string) {
		return this.#all.filter(
			(one) => one.account === account && this.#isLiving(one),
		);
	}

	#isLiving({ expirationDateTime }: Subscription) {
		return Date.parse(expirationDateTime) > this.now();
	}

	#endOf({ expirationDateTime = "" }: Asked): string {
		const until = Date.parse(expirationDateTime);
		if (!(until <= this.now() + LONGEST_MS)) {
			throw refused(
				"Subscription expiration can only be 10080 minutes in the future.",
			);
		}
		return new Date(until).toISOString();
	}

	/** Microsoft makes one only when the address gives its text back. */
	async #check(subscriptionId: string, address: string) {
		const url = new URL(address);
		const text = `Validation: Testing client application reachability for subscription Request-Id: ${randomUUID()}+%`;
		url.searchParams.set("validationToken", text);
		const report: ChangeReport = {
			subscriptionId,
			kind: "AddressCheck",
			outcome: "Sending",
		};
		this.sent.push(report);
		const answer = await this.calls.post(url, {
			headers: { "content-type": "text/plain; charset=utf-8" },
		});
		report.outcome = answer.outcome;
		if (
			answer.outcome !== 200 ||
			answer.text !== text ||
			!answer.type.startsWith("text/plain")
		) {
			throw new GraphError(
				400,
				"ValidationError",
				"Subscription validation request failed. Notification endpoint must respond with 200 OK to validation request.",
			);
		}
	}

	#report(one: Subscription, changeType: ChangeType, eventId: string) {
		const resource = `Users/${one.account}/Events/${eventId}`;
		return this.#send(one, "Change", one.notificationUrl, {
			changeType,
			resource,
			resourceData: {
				"@odata.type": "#Microsoft.Graph.Event",
				"@odata.id": resource,
				id: eventId,
			},
		});
	}

	async #send(
		one: Subscription,
		kind: ChangeReport["kind"],
		to: string,
		facts: object,
	) {
		const { id: subscriptionId, clientState } = one;
		const report: ChangeReport = { subscriptionId, kind, outcome: "Sending" };
		this.sent.push(report);
		const { outcome } = await this.calls.post(new URL(to), {
			headers: { "content-type": "application/json; charset=utf-8" },
			body: JSON.stringify({
				value: [
					{
						subscriptionId,
						subscriptionExpirationDateTime: one.expirationDateTime,
						clientState,
						tenantId: "",
						...facts,
					},
				],
			}),
		});
		report.outcome = outcome;
	}
}
