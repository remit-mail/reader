import type {
	AccountProvider,
	ListedProvider,
	RemoteCalendar,
	RemoteChange,
	RemotePart,
	SignInClient,
	UnreadablePart,
	WatchRequest,
} from "@remit/mail-oauth-service";
import { unusedPort } from "./process-context.js";

export const PROVIDER = "example";

/** An event the way a provider hands it over. */
export const event = (id: string, ...lines: string[]): string =>
	[
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Example//Made up//EN",
		"BEGIN:VEVENT",
		`UID:${id}@example.com`,
		"DTSTAMP:20260801T090000Z",
		...lines,
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");

/**
 * A provider with one calendar, which hands over what it holds the way the
 * calendar part of a real one does.
 */
export class MadeUpProvider {
	list: RemoteCalendar[] = [];
	/** Each read that was asked for, as its calendar and its cursor. */
	readonly reads: { calendarId: string; cursor: string }[] = [];
	/** Without one, as here, remit doesn't ask for reports of changes. */
	client?: SignInClient;
	/** Each request for reports, with how many reads went before it. */
	readonly watches: (WatchRequest & { calendarId: string; after: number })[] =
		[];
	/** What the provider answers to such a request. */
	watch: () => { until: number } | null | Promise<{ until: number }> = () =>
		null;
	/** Runs after a part was handed over, with how many went before it. */
	afterPart: (handedOver: number) => Promise<void> | void = () => {};
	/** Runs once every part is handed over, and before the new cursor is. */
	beforeDone: () => Promise<void> | void = () => {};
	#clock = 1;
	#oldestCursor = 0;
	readonly #parts = new Map<
		string,
		{ part: RemotePart | UnreadablePart; changedAt: number }
	>();

	/** Makes or changes an event, or with a `recurrenceId` one date of it. */
	put(eventId: string, icalData: string, recurrenceId = ""): void {
		this.#set(eventId, recurrenceId, { state: "Present", icalData });
	}

	/** Cancels an event with all its dates, or one date of it. */
	cancel(eventId: string, icalData = "", recurrenceId = ""): void {
		if (recurrenceId === "") {
			for (const [key, { part }] of this.#parts) {
				if (part.at.eventId === eventId) this.#parts.delete(key);
			}
		}
		this.#set(eventId, recurrenceId, { state: "Cancelled", icalData });
	}

	/** Takes a part away without a word, as with a change that a cursor misses. */
	forget(eventId: string, recurrenceId = ""): void {
		this.#parts.delete(`${eventId} ${recurrenceId}`);
	}

	garble(eventId: string): void {
		this.#clock += 1;
		this.#parts.set(`${eventId} `, {
			part: {
				at: { calendarId: "", eventId, recurrenceId: "" },
				state: "Unreadable",
				reason: "unknown time zone",
			},
			changedAt: this.#clock,
		});
	}

	expireCursors(): void {
		this.#clock += 1;
		this.#oldestCursor = this.#clock;
	}

	#set(
		eventId: string,
		recurrenceId: string,
		is: Pick<RemotePart, "state" | "icalData">,
	): void {
		this.#clock += 1;
		this.#parts.set(`${eventId} ${recurrenceId}`, {
			part: {
				at: { calendarId: "", eventId, recurrenceId },
				...is,
				version: String(this.#clock),
				writtenBy: {},
				original: null,
			},
			changedAt: this.#clock,
		});
	}

	async *#readChanges(
		calendarId: string,
		cursor: string,
	): AsyncGenerator<RemoteChange> {
		this.reads.push({ calendarId, cursor });
		const since = Number(cursor);
		if (cursor !== "" && since < this.#oldestCursor) {
			yield { kind: "CursorExpired" };
			return;
		}
		const newCursor = String(this.#clock);
		const held = [...this.#parts.values()];
		const changed = held.filter(
			({ part, changedAt }) =>
				changedAt > since &&
				// A read of everything leaves out the events that are gone.
				!(cursor === "" && part.state === "Cancelled" && !part.at.recurrenceId),
		);
		const withSeries = new Set(
			changed.flatMap(({ part }) => [
				part,
				// A date never comes without its series before it.
				...held
					.filter((one) => one.part.at.eventId === part.at.eventId)
					.filter((one) => one.part.at.recurrenceId === "")
					.map((one) => one.part),
			]),
		);
		const parts = [...withSeries].sort((a, b) => {
			const [left, right] = [a, b].map(
				({ at }) => `${at.eventId} ${at.recurrenceId}`,
			);
			return (left ?? "") < (right ?? "") ? -1 : 1;
		});
		for (const [index, part] of parts.entries()) {
			yield { kind: "Part", part: { ...part, at: { ...part.at, calendarId } } };
			await this.afterPart(index + 1);
		}
		await this.beforeDone();
		yield { kind: "Done", cursor: newCursor };
	}

	listed(): ListedProvider {
		const calendar: NonNullable<AccountProvider["calendar"]> = {
			listCalendars: async () => this.list,
			readChanges: (_token, calendarId, cursor) =>
				this.#readChanges(calendarId, cursor),
			readPart: () => {
				throw new Error("a read asks for no single part");
			},
			findInvitation: () => {
				throw new Error("a read looks for no invitation");
			},
			writtenByOf: () => ({}),
			write: () => {
				throw new Error("a read writes nothing at the provider");
			},
			watch: async (_token, calendarId, request) => {
				this.watches.push({
					...request,
					calendarId,
					after: this.reads.length,
				});
				return this.watch();
			},
			readNotification: () => {
				throw new Error("a read gets no call from the provider");
			},
		};
		return {
			client: this.client,
			provider: {
				key: PROVIDER,
				name: "Example",
				look: { logo: "<svg/>", description: "Example mail.", pages: [] },
				outsideClassificationNeedsConsent: false,
				signIn: unusedPort("signIn"),
				calendar,
			},
		};
	}
}
