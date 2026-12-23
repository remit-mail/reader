// Writes the line on the update screen from the titles of the commits in a
// release. New features come first, then fixes, then speed. A title that does
// not fit is counted instead, and a title that is too long by itself is cut.
const TITLE = /^(\w+)(?:\([^)]*\))?!?: (.+)$/;
const PULL_REQUEST = /(?: \(#\d+\))+$/;
const SHOWN_TYPES = ["feat", "fix", "perf"];
const NOTHING_TO_SHOW = "Small internal improvements";
const CUT = "...";

const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);

const readableTitles = (subjects) => {
	const parsed = subjects
		.map((subject) => subject.replace(PULL_REQUEST, "").match(TITLE))
		.filter(Boolean);
	return SHOWN_TYPES.flatMap((shown) =>
		parsed
			.filter(([, type]) => type === shown)
			.map(([, , text]) => capitalize(text.trim())),
	);
};

const withRest = (text, rest) => {
	if (rest === 0) return text;
	return `${text}; and ${rest} more ${rest === 1 ? "change" : "changes"}`;
};

const cutToFit = (title, rest, maxLength) => {
	const room = maxLength - withRest(CUT, rest).length;
	const words = title.slice(0, room + 1).split(" ");
	const text =
		words.length > 1 ? words.slice(0, -1).join(" ") : title.slice(0, room);
	return withRest(`${text}${CUT}`, rest);
};

export const releaseLine = (subjects, maxLength) => {
	const titles = readableTitles(subjects);
	if (titles.length === 0) return NOTHING_TO_SHOW;

	const line = (shown) =>
		withRest(shown.join("; "), titles.length - shown.length);
	const shown = [];
	for (const title of titles) {
		if (line([...shown, title]).length <= maxLength) shown.push(title);
	}
	if (shown.length > 0) return line(shown);
	return cutToFit(titles[0], titles.length - 1, maxLength);
};
