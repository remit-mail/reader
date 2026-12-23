/**
 * The base64 of a picture, behind the start of its address. That start has to
 * stand where an address does, so a web link with one inside it stays whole.
 */
const PICTURE =
	/(?<=(?:["'(>\s]|&quot;|\s(?:src|background)=)data:image\/[^\s"'<>(),]{1,64};base64,)[a-z0-9+/=]+/gi;

/** More than the start of an address that `PICTURE` looks for. */
const HELD = 128;

/**
 * HTML without the pictures written into it, read in pieces, so that they are
 * never held together. The start of an address stays, and no character that HTML
 * is built with goes.
 */
export async function* withoutPictures(
	html: AsyncIterable<Buffer>,
): AsyncGenerator<Buffer> {
	let held = "";
	for await (const piece of html) {
		// One character for each byte, so a cut inside a character does no harm.
		const kept = (held + piece.toString("latin1")).replace(PICTURE, "");
		// The end can be half an address, or one whose picture goes on.
		held = kept.slice(-HELD);
		yield Buffer.from(kept.slice(0, -HELD), "latin1");
	}
	yield Buffer.from(held, "latin1");
}
