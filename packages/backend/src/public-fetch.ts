import { BlockList } from "node:net";
import { Agent, buildConnector, fetch as undiciFetch } from "undici";
import { AddressRefused } from "./address-refused.js";

const INTERNAL_IPV4 = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["224.0.0.0", 3],
] as const;

const INTERNAL_IPV6 = [
	["::", 96],
	["64:ff9b:1::", 48],
	["2001::", 32],
	["2002::", 16],
	["fc00::", 7],
	["fe80::", 9],
	["ff00::", 8],
] as const;

/** Every address that is not on the public internet. */
export const internalAddresses = new BlockList();
for (const [net, prefix] of INTERNAL_IPV4) {
	internalAddresses.addSubnet(net, prefix, "ipv4");
	// The same address behind the NAT64 gateway of an IPv6-only network.
	internalAddresses.addSubnet(`64:ff9b::${net}`, 96 + prefix, "ipv6");
}
for (const [net, prefix] of INTERNAL_IPV6) {
	internalAddresses.addSubnet(net, prefix, "ipv6");
}

/**
 * A fetch that connects to none of the `refused` addresses. The address is
 * checked as each connection is made, so a redirect and a changed DNS answer
 * pass the same check.
 */
export const fetchExcept = (refused: BlockList) => {
	// `tls.connect` ignores a block list, so TLS starts on a connection that
	// `net.connect` already made.
	const connect = buildConnector({
		blockList: refused,
	} as buildConnector.BuildOptions);
	const startTls = buildConnector({});
	const dispatcher = new Agent({
		connect: (options, callback) => {
			if (options.protocol !== "https:") return connect(options, callback);
			connect(
				{ ...options, protocol: "http:", port: options.port || "443" },
				(...[error, socket]) =>
					error
						? callback(error, null)
						: startTls({ ...options, httpSocket: socket }, callback),
			);
		},
	});
	const fetch = undiciFetch as unknown as typeof globalThis.fetch;
	return (url: string | URL, init?: RequestInit): Promise<Response> =>
		fetch(url, { ...init, dispatcher } as RequestInit).catch((error) => {
			if (error.cause?.code === "ERR_IP_BLOCKED") throw new AddressRefused();
			throw error;
		});
};

/** `fetch` for a server inside a network: it reaches the public internet only. */
export const publicFetch = fetchExcept(internalAddresses);
