import { createHash } from "node:crypto";
import type { RowToRebuild } from "@remit/data-ports";
import { isValidMessageId } from "@remit/data-ports/id";
import { likenessOf, type SightedMail } from "./mail-identity.js";

/**
 * Pure matching logic for the UIDVALIDITY cursor rebuild (issue #1272).
 *
 * UIDs are cursor positions on the server's axis. When UIDVALIDITY changes, the
 * axis is gone but the data isn't — this reconciles a fresh envelope-level
 * snapshot (UID, envelope, size and INTERNALDATE, no body fetch) against the
 * rows already stored for the mailbox, by what the mail is rather than by
 * position.
 *
 * Whether a proof is the only one of its kind shows after the last part of the
 * folder. So both sides are read in parts, and kept as a UID and a digest of each
 * proof instead of an envelope.
 */

/** One server message from the cheap envelope-only rebuild FETCH. */
export interface CursorRebuildSnapshot extends SightedMail {
	/** INTERNALDATE in epoch milliseconds. */
	internalDate: number;
}

type Dated = CursorRebuildSnapshot | RowToRebuild;

const envelopeAndSizeOf = (mail: Dated): string =>
	JSON.stringify([
		likenessOf(mail),
		mail.fromEmail ?? "",
		mail.subject ?? "",
		mail.rfc822Size,
	]);

/**
 * What proves that a row and a mail are the same one, the strongest first. The
 * arrival time tells look-alikes apart. Without it, only a Message-ID proves
 * anything.
 */
const PROOFS: ((mail: Dated) => string | undefined)[] = [
	(mail) => JSON.stringify([envelopeAndSizeOf(mail), mail.internalDate]),
	(mail) =>
		isValidMessageId(mail.messageIdHeader)
			? envelopeAndSizeOf(mail)
			: undefined,
];

const DIGEST_BYTES = 16;
const NO_PROOF = "\0".repeat(DIGEST_BYTES);

/** The mails of a folder, or its rows, without their envelopes. */
export class RebuildSide {
	readonly uids: number[] = [];
	/** For each proof, the digests of each part one after the other. */
	readonly #digests: Buffer[][] = PROOFS.map(() => []);

	add(part: readonly Dated[]): void {
		for (const { uid } of part) this.uids.push(uid);
		for (const [at, proofOf] of PROOFS.entries()) {
			const digests = Buffer.alloc(part.length * DIGEST_BYTES);
			for (const [index, item] of part.entries()) {
				const proof = proofOf(item);
				if (proof === undefined) continue;
				createHash("sha256")
					.update(proof)
					.digest()
					.copy(digests, index * DIGEST_BYTES, 0, DIGEST_BYTES);
			}
			this.#digests[at]?.push(digests);
		}
	}

	/** The index of each item that has this proof, and the digest of it. */
	*digestsOf(proof: number): Generator<[index: number, digest: string]> {
		let index = 0;
		for (const part of this.#digests[proof] ?? []) {
			for (let at = 0; at < part.length; at += DIGEST_BYTES) {
				const digest = part.toString("latin1", at, at + DIGEST_BYTES);
				if (digest !== NO_PROOF) yield [index, digest];
				index += 1;
			}
		}
	}
}

/** In place of the index of a mail or a row. */
const NONE = -1;
const SHARED = -2;

/**
 * Match the mails of the server against the mailbox's existing rows. Answers for
 * each row the index of its mail, or a negative number. A proof counts only when
 * exactly one row and one mail share it; anything less stays in doubt, because a
 * row bound to another mail would later delete that mail.
 *
 * Pure and side-effect free: the caller is responsible for acting on the outcome.
 */
export const matchCursorRebuild = (
	mails: RebuildSide,
	rows: RebuildSide,
): Int32Array => {
	const mailOf = new Int32Array(rows.uids.length).fill(NONE);
	const isTaken = new Uint8Array(mails.uids.length);
	for (const proof of PROOFS.keys()) {
		const rowBy = new Map<string, number>();
		for (const [row, digest] of rows.digestsOf(proof)) {
			if (mailOf[row] !== NONE) continue;
			rowBy.set(digest, rowBy.has(digest) ? SHARED : row);
		}
		const found = new Int32Array(rows.uids.length).fill(NONE);
		for (const [mail, digest] of mails.digestsOf(proof)) {
			const row = rowBy.get(digest) ?? SHARED;
			if (row === SHARED || isTaken[mail]) continue;
			found[row] = found[row] === NONE ? mail : SHARED;
		}
		found.forEach((mail, row) => {
			if (mail < 0) return;
			mailOf[row] = mail;
			isTaken[mail] = 1;
		});
	}
	return mailOf;
};
