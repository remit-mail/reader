import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { type AddressInfo, BlockList, isIP } from "node:net";
import { after, before, describe, it } from "node:test";
import { AddressRefused } from "./address-refused.js";
import { fetchExcept, internalAddresses, publicFetch } from "./public-fetch.js";

const isInternal = (address: string): boolean =>
	internalAddresses.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

describe("the addresses inside a network", () => {
	for (const address of [
		"0.0.0.0",
		"10.1.2.3",
		"100.64.0.1",
		"100.127.255.255",
		"127.0.0.1",
		"169.254.169.254",
		"172.16.0.1",
		"172.31.255.255",
		"192.168.1.1",
		"224.0.0.1",
		"255.255.255.255",
		"::",
		"::1",
		"::127.0.0.1",
		"::ffff:10.0.0.1",
		"::ffff:7f00:1",
		"64:ff9b::192.168.1.1",
		"64:ff9b:1::1",
		"2002:0a00:0001::1",
		"fc00::1",
		"fd00:ec2::254",
		"fe80::1",
		"ff02::1",
	])
		it(`has ${address}`, () => assert.equal(isInternal(address), true));

	for (const address of [
		"1.1.1.1",
		"100.63.255.255",
		"100.128.0.0",
		"172.15.255.255",
		"172.32.0.0",
		"192.167.255.255",
		"223.255.255.255",
		"::ffff:1.1.1.1",
		"64:ff9b::1.1.1.1",
		"2606:4700:4700::1111",
		"2a00:1450:4001::1",
	])
		it(`doesn't have ${address}`, () =>
			assert.equal(isInternal(address), false));
});

describe("fetching from the public internet only", () => {
	let server: Server;
	let port: number;
	let connections = 0;
	const requested: (string | undefined)[] = [];

	before(async () => {
		server = createServer((req, res) => {
			requested.push(req.url);
			if (req.url === "/redirect")
				res.writeHead(302, { Location: `http://127.0.0.2:${port}/picture` });
			res.end("picture");
		});
		server.on("connection", () => {
			connections++;
		});
		await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
		port = (server.address() as AddressInfo).port;
	});
	after(() => server.close());

	const connectionsOf = async (run: () => Promise<unknown>) => {
		const before = connections;
		await run();
		return connections - before;
	};

	for (const host of ["127.0.0.1", "localhost", "[::ffff:127.0.0.1]"])
		for (const scheme of ["http", "https"])
			it(`makes no connection to ${scheme}://${host}`, async () => {
				const made = await connectionsOf(() =>
					assert.rejects(
						publicFetch(`${scheme}://${host}:${port}/`),
						AddressRefused,
					),
				);
				assert.equal(made, 0);
			});

	describe("where only 127.0.0.2 is refused", () => {
		const refused = new BlockList();
		refused.addAddress("127.0.0.2");
		const fetch = fetchExcept(refused);

		it("fetches from another address", async () => {
			const response = await fetch(`http://127.0.0.1:${port}/picture`);
			assert.equal(await response.text(), "picture");
		});

		it("starts TLS with another address", async () => {
			const made = await connectionsOf(() =>
				assert.rejects(
					fetch(`https://127.0.0.1:${port}/`),
					(error: Error) =>
						(error.cause as { code: string }).code ===
						"ERR_SSL_WRONG_VERSION_NUMBER",
				),
			);
			assert.equal(made, 1);
		});

		it("doesn't follow a redirect to the refused one", async () => {
			requested.length = 0;
			await assert.rejects(
				fetch(`http://127.0.0.1:${port}/redirect`),
				AddressRefused,
			);
			assert.deepEqual(requested, ["/redirect"]);
		});
	});
});
