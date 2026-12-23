import assert from "node:assert/strict";
import { it } from "node:test";
import ICAL from "ical.js";
import { showsTwice, timeZoneDefinition, wallSeconds } from "./time-zone.js";

const DAY = 86_400;

/** Six days apart, so the hour moves along and both sides of a change come by. */
const STEP = 6 * DAY + 5 * 3600;

it("says what the platform says, for rules that changed and for one that moves with Ramadan", () => {
	for (const zone of [
		"Europe/Amsterdam",
		"America/New_York",
		"America/Sao_Paulo",
		"Africa/Casablanca",
		"Australia/Lord_Howe",
		"Asia/Kolkata",
	]) {
		const definition = new ICAL.Timezone({
			component: timeZoneDefinition(zone),
			tzid: zone,
		});
		for (let at = 0; at < Date.UTC(2038, 0) / 1000; at += STEP) {
			if (showsTwice(zone, at)) continue;
			const wall = wallSeconds(zone, at);
			const time = ICAL.Time.fromDateTimeString(
				new Date(wall * 1000).toISOString().slice(0, 19),
			);
			time.zone = definition;

			assert.equal(
				time.utcOffset(),
				wall - at,
				`${zone} at ${new Date(at * 1000).toISOString()}`,
			);
		}
	}
});

it("goes on after the years it was worked out for", () => {
	const text = timeZoneDefinition("Europe/Amsterdam").toString();

	assert.match(text, /RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU\r\n/);
	assert.match(text, /RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU\r\n/);
});
