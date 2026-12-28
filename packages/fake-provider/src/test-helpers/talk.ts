import { connect } from "node:net";
import type { MailServerAddress } from "../types.js";

/** Says every line at once to a mail server, and answers all that it said. */
export const talkTo = (
	{ host, port }: MailServerAddress,
	lines: string[],
): Promise<string> =>
	new Promise((resolve, reject) => {
		let heard = "";
		connect(port, host)
			.setEncoding("latin1")
			.on("data", (piece) => {
				heard += piece;
			})
			.on("error", reject)
			.on("close", () => resolve(heard))
			.write(`${lines.join("\r\n")}\r\n`, "latin1");
	});

/** How a mail program hands over a token. */
export const xoauth2 = (user: string, token: string | undefined): string =>
	Buffer.from(`user=${user}\x01auth=Bearer ${token}\x01\x01`).toString(
		"base64",
	);
