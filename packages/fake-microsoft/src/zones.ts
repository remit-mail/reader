import { instantOf } from "@remit/fake-provider";
import { notCovered } from "./errors.js";
import type { EventTime } from "./types.js";

/** Of the zones that Windows knows, the ones that tests use. */
const ZONES: Record<string, string> = {
	UTC: "UTC",
	"Eastern Standard Time": "America/New_York",
	"GMT Standard Time": "Europe/London",
	"India Standard Time": "Asia/Kolkata",
	"New Zealand Standard Time": "Pacific/Auckland",
	"Tokyo Standard Time": "Asia/Tokyo",
	"W. Europe Standard Time": "Europe/Berlin",
	/** What an old Outlook leaves. Nobody can say which zone it is. */
	"tzone://Microsoft/Custom": "Europe/Berlin",
};

const clockOf = (zone: string): string => {
	const clock = ZONES[zone];
	if (clock === undefined) throw notCovered(`time zone ${zone}`);
	return clock;
};

export const instantAt = (wall: string, zone: string): number =>
	instantOf(wall, clockOf(zone));

/** A time as Microsoft writes it when nobody asked for a zone. */
export const inUtc = (instant: number): EventTime => ({
	dateTime: `${new Date(instant).toISOString().slice(0, 23)}0000`,
	timeZone: "UTC",
});

export const DAY_MS = 86_400_000;

/** Days as `2026-03-01`, counted without a clock. */
export const addDays = (date: string, days: number): string =>
	new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);

export const daysBetween = (from: string, to: string): number =>
	Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
