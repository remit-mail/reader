/**
 * A query-string boolean, as three states.
 *
 * Query strings carry text; openapi-backend coerces where the schema says
 * boolean and leaves the raw string where it cannot, so both forms are read.
 * Anything else — absent, or a value that is neither — is `undefined`, and
 * every caller decides what that means for its own parameter. Folding
 * "not stated" into `false` would turn an absent `unread` into "only read
 * mail": a filter nobody asked for, and the opposite of the one they might
 * have meant.
 */
export const toBoolean = (
	value: boolean | string | undefined,
): boolean | undefined => {
	if (value === true || value === "true") return true;
	if (value === false || value === "false") return false;
	return undefined;
};
