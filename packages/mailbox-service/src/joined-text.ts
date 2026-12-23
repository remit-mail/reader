const PIECES_HELD = 1024;

/**
 * A text built from many small pieces. A string that grows by one piece at a time
 * keeps every piece as an object of its own, several times the size of the text.
 */
export class JoinedText {
	private readonly joined: string[] = [];
	private pieces: string[] = [];

	constructor(private readonly onAdd?: (piece: string) => void) {}

	add(piece: string): void {
		this.onAdd?.(piece);
		if (this.pieces.push(piece) < PIECES_HELD) return;
		this.joined.push(this.pieces.join(""));
		this.pieces = [];
	}

	toString(): string {
		return this.joined.join("") + this.pieces.join("");
	}
}
