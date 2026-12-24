/** What a token says about the person. Null when it is no readable JWT. */
export const parseJwtClaims = (
	token: string,
): Record<string, unknown> | null => {
	const parts = token.split(".");
	if (parts.length !== 3) return null;
	try {
		return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
	} catch {
		return null;
	}
};
