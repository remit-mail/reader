import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough, type Readable } from "node:stream";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import type { S3Client } from "@aws-sdk/client-s3";
import { createS3StorageService } from "./s3.js";

const halfReadBody = async (): Promise<{
	source: PassThrough;
	body: Readable;
}> => {
	const source = new PassThrough();
	source.write(gzipSync("a mail body").subarray(0, 12));
	const client = {
		send: async () => ({ Body: source, ContentEncoding: "gzip" }),
	} as unknown as S3Client;
	const body = await createS3StorageService(
		client,
		"bucket",
	).retrieveMessageBodyStream("cfg", "acc", "msg");
	assert.ok(body);
	return { source, body };
};

describe("a gzipped S3 body that stops halfway", () => {
	it("passes a dropped connection on to its reader", async () => {
		const { source, body } = await halfReadBody();
		const failed = once(body, "error", { signal: AbortSignal.timeout(2_000) });
		body.resume();
		source.destroy(new Error("socket hang up"));
		const [error] = await failed;
		assert.equal(error.message, "socket hang up");
	});

	it("closes the connection when its reader gives up", async () => {
		const { source, body } = await halfReadBody();
		const closed = new Promise((resolve) => source.once("close", resolve));
		body.destroy();
		await closed;
	});
});
