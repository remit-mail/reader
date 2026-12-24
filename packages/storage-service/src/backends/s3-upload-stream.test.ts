import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import {
	AbortMultipartUploadCommand,
	CompleteMultipartUploadCommand,
	CreateMultipartUploadCommand,
	PutObjectCommand,
	type S3Client,
	UploadPartCommand,
} from "@aws-sdk/client-s3";
import { computeChecksum } from "../storage.js";
import { createS3StorageService } from "./s3.js";

const MAIL = randomBytes(12 * 1024 * 1024);

function* pieces(until = MAIL.length): Generator<Buffer> {
	for (let at = 0; at < until; at += 1_000_000) {
		yield MAIL.subarray(at, Math.min(at + 1_000_000, until));
	}
	if (until < MAIL.length) throw new Error("the rest did not come");
}

/** A bucket that keeps an upload in parts to itself until it is completed. */
const fakeBucket = () => {
	const stored: Buffer[] = [];
	const uploads = new Map<string, Map<number, Buffer>>();
	const send = async (command: unknown): Promise<unknown> => {
		if (command instanceof PutObjectCommand) {
			stored.push(Buffer.from(command.input.Body as Uint8Array));
			return {};
		}
		if (command instanceof CreateMultipartUploadCommand) {
			uploads.set("upload", new Map());
			return { UploadId: "upload" };
		}
		if (command instanceof UploadPartCommand) {
			const { PartNumber = 0, Body } = command.input;
			uploads.get("upload")?.set(PartNumber, Buffer.from(Body as Uint8Array));
			return { ETag: `"${PartNumber}"` };
		}
		if (command instanceof CompleteMultipartUploadCommand) {
			const parts = [...(uploads.get("upload") ?? [])].sort(
				([one], [other]) => one - other,
			);
			stored.push(Buffer.concat(parts.map(([, part]) => part)));
			uploads.delete("upload");
			return {};
		}
		if (command instanceof AbortMultipartUploadCommand) {
			uploads.delete("upload");
			return {};
		}
		throw new Error(`unexpected command: ${String(command)}`);
	};
	const config = {
		requestHandler: {},
		requestChecksumCalculation: async () => "WHEN_REQUIRED",
		endpoint: async () => ({
			protocol: "https:",
			hostname: "bucket.example",
			path: "/",
		}),
	};
	const client = { send, config } as unknown as S3Client;
	const storage = createS3StorageService(client, "bucket");
	const store = (content: Readable) =>
		storage.storeMessageBody({
			accountConfigId: "cfg",
			accountId: "acc",
			messageId: "msg",
			content,
		});
	return { store, stored, uploads };
};

describe("a mail stored on S3 piece by piece", () => {
	it("is the same object as a whole one", async () => {
		const { store, stored } = fakeBucket();

		const ref = await store(Readable.from(pieces()));

		assert.equal(stored.length, 1);
		assert.ok(gunzipSync(stored[0]).equals(MAIL));
		assert.equal(ref.checksumSha256, computeChecksum(MAIL));
		assert.equal(ref.sizeBytes, stored[0].length);
	});

	it("leaves no object and no upload when it breaks off, and the next try ends right", async () => {
		const { store, stored, uploads } = fakeBucket();

		await assert.rejects(store(Readable.from(pieces(11_000_000))), {
			message: "the rest did not come",
		});
		assert.equal(stored.length, 0);
		assert.equal(uploads.size, 0);

		await store(Readable.from(pieces()));
		assert.ok(gunzipSync(stored[0]).equals(MAIL));
	});
});
