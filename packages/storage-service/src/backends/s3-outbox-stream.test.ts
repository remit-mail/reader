import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { it, type TestContext } from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { createS3StorageService } from "./s3.js";

const FILE = randomBytes(6 * 1024 * 1024);

function* pieces(until = FILE.length): Generator<Buffer> {
	for (let at = 0; at < until; at += 65_536) {
		yield FILE.subarray(at, Math.min(at + 65_536, until));
	}
	if (until < FILE.length) throw new Error("the rest did not come");
}

const storeOn = async (t: TestContext, bucket: RequestListener) => {
	const server = createServer(bucket).listen(0, "127.0.0.1");
	await new Promise((listening) => server.once("listening", listening));
	t.after(() => server.close());
	const client = new S3Client({
		region: "eu-west-1",
		endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		forcePathStyle: true,
		credentials: { accessKeyId: "id", secretAccessKey: "secret" },
		requestChecksumCalculation: "WHEN_REQUIRED",
	});
	t.after(() => client.destroy());
	const storage = createS3StorageService(client, "bucket");
	return (stream: Readable) =>
		storage.storeOutboxAttachment({
			accountConfigId: "cfg",
			accountId: "acc",
			outboxMessageId: "draft",
			outboxAttachmentId: "att",
			content: { stream, sizeBytes: FILE.length },
		});
};

it("sends a file of a draft to S3 in one request as it comes, and gives up on one that breaks off", async (t) => {
	const bodies: Promise<Buffer | null>[] = [];
	const store = await storeOn(t, (request, response) => {
		bodies.push(
			buffer(request).then(
				(body) => {
					response.end();
					return body;
				},
				() => null,
			),
		);
	});

	await assert.rejects(store(Readable.from(pieces(3_000_000))), {
		message: "the rest did not come",
	});
	await store(Readable.from(pieces()));

	const [broken, whole, ...more] = await Promise.all(bodies);
	assert.equal(broken, null);
	assert.ok(whole?.equals(FILE));
	assert.deepEqual(more, []);
});
