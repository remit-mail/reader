import { gunzipSync } from "node:zlib";

/** The inflated bytes, or null once they pass `maxBytes`: inflating stops there. */
export const gunzipWithin = (
	compressed: Buffer,
	maxBytes: number,
): Buffer | null => {
	try {
		return gunzipSync(compressed, { maxOutputLength: maxBytes });
	} catch (error: unknown) {
		if (
			error instanceof RangeError &&
			"code" in error &&
			error.code === "ERR_BUFFER_TOO_LARGE"
		) {
			return null;
		}
		throw error;
	}
};
