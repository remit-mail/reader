import {
	addAbortSignal,
	pipeline,
	type Readable,
	Transform,
} from "node:stream";
import {
	type AttachmentName,
	AttachmentNotCopiedError,
} from "@remit/data-ports/errors";

/**
 * How long storage may be silent. Storage that works moves something within a
 * second or two, and a disk that slept within about ten. It has to end before
 * the ones waiting for the answer do: a gateway in front of a Lambda gives up
 * after 29 seconds, and then the person never hears what went wrong.
 */
export const STORAGE_SILENCE_LIMIT_MS = 20_000;

/**
 * Runs work on storage for as long as bytes move, however long that takes, and
 * ends it when none did for `STORAGE_SILENCE_LIMIT_MS`. Each piece that goes
 * through a stream given to `watched` counts, and it goes through only once what
 * reads it has taken the one before. The streams are closed whichever way the
 * work ends, so a store that waits for the rest stores nothing.
 */
export const whileBytesMove = async <T>(
	file: AttachmentName,
	work: (watched: (source: Readable) => Readable) => Promise<T>,
): Promise<T> => {
	const stopped = new AbortController();
	const silence = new Promise<never>((_, reject) => {
		stopped.signal.addEventListener("abort", () =>
			reject(new AttachmentNotCopiedError(file)),
		);
	});
	const stop = () => stopped.abort();
	let timer = setTimeout(stop, STORAGE_SILENCE_LIMIT_MS);
	const watched = (source: Readable): Readable =>
		addAbortSignal(
			stopped.signal,
			pipeline(
				source,
				new Transform({
					transform: (piece, _encoding, done) => {
						clearTimeout(timer);
						timer = setTimeout(stop, STORAGE_SILENCE_LIMIT_MS);
						done(null, piece);
					},
				}),
				() => {},
			),
		);
	return Promise.race([work(watched), silence]).finally(() => {
		clearTimeout(timer);
		stop();
	});
};
