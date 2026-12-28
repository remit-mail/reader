import { randomUUID } from "node:crypto";
import { Calls } from "@remit/fake-provider";
import type { ChangeType } from "./calendar.js";
import { GraphError, notCovered } from "./errors.js";
import type { ChangeReport } from "./types.js";

/** https://learn.microsoft.com/en-us/graph/api/resources/subscription#subscription-lifetime */
const LONGEST_MS = 10_080 * 60_000;
const CLIENT_STATE_LIMIT = 128;

interface Subscription {
	id: string;
	account: string;
	resource: string;
	changeType: string;
	notificationUrl: string;
	clientState?: string;
	expirationDateTime: string;
}

type Asked = Partial<Subscription>;

const refused = (message: string) =>
	new GraphError(400, "InvalidRequest", message);

/** https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks */
export class Subscriptions {
	readonly sent: ChangeReport[] = [];
	readonly calls = new Calls();
	/** How many of the next reports get lost. */
	toLose = 0;
	#all: Subscription[] = [];

	constructor(readonly now: () => number) {}

	/** What one person asked for. Microsoft doesn't give the `clientState` back. */
	list(account: string) {
		return this.#livingOf(account).map(({ account: _, ...one }) => ({
			...one,
			clientState: null,
		}));
	}

	async create(account: string, asked: Asked) {
		const { resource, changeType = "", notificationUrl = "" } = asked;
		const { clientState, expirationDateTime = "" } = asked;
		if (resource !== "me/events" && resource !== "/me/events") {
			throw notCovered(`reports of ${resource}`);
		}
		if (!notificationUrl.startsWith("https://")) {
			throw refused("Subscription notification URL must be HTTPS.");
		}
		if ((clientState?.length ?? 0) > CLIENT_STATE_LIMIT) {
			throw refused("clientState is too long.");
		}
		const until = Date.parse(expirationDateTime);
		if (!(until <= this.now() + LONGEST_MS)) {
			throw refused(
				"Subscription expiration can only be 10080 minutes in the future.",
			);
		}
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
		await this.#check(id, notificationUrl);
		const made: Subscription = {
			id,
			account,
			resource,
			changeType,
			notificationUrl,
			clientState,
			expirationDateTime: new Date(until).toISOString(),
		};
		this.#all.push(made);
		const { account: _, ...shown } = made;
		return shown;
	}

	delete(account: string, id: string) {
		if (!this.#livingOf(account).some((one) => one.id === id)) {
			throw new GraphError(
				404,
				"ResourceNotFound",
				"The object was not found.",
			);
		}
		this.#all = this.#all.filter((one) => one.id !== id);
	}

	/** Every sign-in of this person ended, and its reports with it. */
	end(account: string) {
		this.#all = this.#all.filter((one) => one.account !== account);
	}

	changed(account: string, changeType: ChangeType, eventId: string) {
		for (const one of this.#livingOf(account)) {
			if (one.changeType.split(",").includes(changeType)) {
				void this.#report(one, changeType, eventId);
			}
		}
	}

	#livingOf(account: string) {
		return this.#all.filter(
			(one) =>
				one.account === account &&
				Date.parse(one.expirationDateTime) > this.now(),
		);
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

	async #report(one: Subscription, changeType: ChangeType, eventId: string) {
		const { id: subscriptionId, account, clientState } = one;
		const report: ChangeReport = {
			subscriptionId,
			kind: "Change",
			outcome: "Sending",
		};
		this.sent.push(report);
		if (this.toLose > 0) {
			this.toLose -= 1;
			report.outcome = "Lost";
			return;
		}
		const resource = `Users/${account}/Events/${eventId}`;
		const { outcome } = await this.calls.post(new URL(one.notificationUrl), {
			headers: { "content-type": "application/json; charset=utf-8" },
			body: JSON.stringify({
				value: [
					{
						subscriptionId,
						subscriptionExpirationDateTime: one.expirationDateTime,
						clientState,
						changeType,
						resource,
						tenantId: "",
						resourceData: {
							"@odata.type": "#Microsoft.Graph.Event",
							"@odata.id": resource,
							id: eventId,
						},
					},
				],
			}),
		});
		report.outcome = outcome;
	}
}
