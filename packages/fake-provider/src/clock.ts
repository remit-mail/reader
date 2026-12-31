const HAS_OFFSET = /(?:Z|[+-]\d\d:?\d\d)$/i;

/** The clock on the wall in a zone, as `2026-03-01T10:00:00`. */
export const wallTime = (instant: number, zone: string): string => {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		})
			.formatToParts(instant)
			.map(({ type, value }) => [type, value]),
	);
	return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
};

/** How far the clock of a zone is ahead of UTC, in milliseconds. */
export const offsetAt = (instant: number, zone: string) =>
	Date.parse(`${wallTime(instant, zone)}Z`) - Math.floor(instant / 1000) * 1000;

/** The moment at which the clock of a zone shows this. */
export const instantOf = (dateTime: string, zone: string): number => {
	if (HAS_OFFSET.test(dateTime)) return Date.parse(dateTime);
	const asUtc = Date.parse(`${dateTime}Z`);
	const guess = asUtc - offsetAt(asUtc, zone);
	return asUtc - offsetAt(guess, zone);
};
