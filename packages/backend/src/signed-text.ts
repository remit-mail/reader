import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * A text with a signature behind it, for something that comes back to remit from
 * outside. The label is part of the key, so a text for one use never passes for
 * one of another.
 */
export const signText = (
	label: string,
	text: string,
	clientSecret: string,
): string => {
	const key = createHmac("sha256", `${label}:${clientSecret}`)
		.update("")
		.digest();
	const signature = createHmac("sha256", key).update(text).digest("base64url");
	return `${text}.${signature}`;
};

/** The text without its signature. Null when remit didn't sign it. */
export const readSignedText = (
	label: string,
	signed: string,
	clientSecret: string,
): string | null => {
	const text = signed.slice(0, Math.max(0, signed.lastIndexOf(".")));
	const given = Buffer.from(signed);
	const right = Buffer.from(signText(label, text, clientSecret));
	return given.length === right.length && timingSafeEqual(given, right)
		? text
		: null;
};
