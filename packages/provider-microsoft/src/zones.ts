import { canonicalZone } from "@remit/calendar-service";
import { findIana, findWindows } from "windows-iana";
import { Refusal } from "./refusal.js";

/** What Microsoft calls UTC in some events, next to its usual name. */
const ALSO_UTC = "tzone://Microsoft/Utc";

/**
 * The zone that Microsoft's word means, or null when nobody can tell. The word is
 * mostly a name of Windows, and it can be one of IANA too:
 * https://learn.microsoft.com/en-us/graph/api/resources/datetimetimezone
 */
export const zoneOf = (timeZone: string): string | null =>
	timeZone === ALSO_UTC
		? "UTC"
		: canonicalZone(findIana(timeZone)[0] ?? timeZone);

/** What Microsoft calls a zone. Several zones can share one name there. */
export const microsoftZoneOf = (timeZone: string): string => {
	const zone = canonicalZone(timeZone);
	const name = zone === null ? undefined : findWindows(zone)[0];
	if (!name) {
		throw new Refusal(`Microsoft doesn't know the time zone "${timeZone}".`);
	}
	return name;
};
