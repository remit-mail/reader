/** What stands in front of a picture that is written into HTML. */
const MARK = ";base64,";
const PICTURE = /(?<=;base64,)[a-z0-9+/=]+/gi;

/**
 * HTML without the pictures written into it, read in pieces, so that they are
 * never held together. What stands in front of a picture stays, and no character
 * that HTML is built with goes. `onEnd` hears how many characters are left out.
 */
export async function* withoutPictures(
	html: AsyncIterable<Buffer>,
	onEnd: (leftOut: number) => void,
): AsyncGenerator<Buffer> {
	let held = "";
	let leftOut = 0;
	for await (const piece of html) {
		// One character for each byte, so a cut inside a character does no harm.
		const read = held + piece.toString("latin1");
		const kept = read.replace(PICTURE, "");
		leftOut += read.length - kept.length;
		// The end can be half a mark, or a mark whose picture goes on.
		held = kept.slice(-MARK.length);
		yield Buffer.from(kept.slice(0, -MARK.length), "latin1");
	}
	yield Buffer.from(held, "latin1");
	onEnd(leftOut);
}

/**
 * Whether words made from HTML can hold a picture as text, because the sender
 * wrote its address out or linked to it. The `;` can be the end of an entity.
 */
export const mayShowPicture = (words: string): boolean =>
	/base64,/i.test(words);
