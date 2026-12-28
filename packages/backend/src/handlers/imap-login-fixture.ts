import { once } from "node:events";
import { type AddressInfo, connect, createServer } from "node:net";
import type { RemitClient } from "../service/data-client.js";

/** Lets this client in at every IMAP server, whatever its address. */
export const letInAtEveryImapServer = async (
	client: RemitClient,
): Promise<void> => {
	const server = createServer((socket) => {
		socket.on("error", () => undefined);
		socket.write("* OK [CAPABILITY IMAP4rev1 AUTH=XOAUTH2 SASL-IR] ready\r\n");
		socket.on("data", (data) => {
			for (const line of data.toString().trim().split("\r\n")) {
				socket.write(`${line.split(" ")[0]} OK done\r\n`);
			}
		});
	});
	server.listen(0, "127.0.0.1");
	server.unref();
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	client.mailTransports.imap = () => ({
		connect: (_server, onConnect) => connect(port, "127.0.0.1", onConnect),
		upgrade: (socket) => socket,
	});
};
